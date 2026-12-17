// SPDX-License-Identifier: AGPL-3.0-or-later
//! Pure DSP: built-in insert plugins (EQ / compressor / gate /
//! gain with integrated limiter, zero latency), mixer strip, resampler to 48 kHz, silence
//! detection, latency delay, PCM
//! framing. No allocation-heavy work beyond caller-provided buffers
//! where practical; built-in `process` paths never allocate, lock,
//! do IO or log.

pub const SAMPLE_RATE: u32 = 48_000;
pub const BLOCK_FRAMES: usize = 240; // 5 ms at 48 kHz (2026-12-15 latency pass; was 480/10 ms)

// ---------------------------------------------------------------------------
// Built-in insert plugins: EQ (3 sections, each selectable
// high-pass / peaking / low-pass), soft-knee compressor, gate,
// and gain (-inf to +48 dB) with an integrated limiter section
// (optional true-peak detection; the former standalone limiter
// and upward compression were removed 2026-12-15).
// The four built-ins are
// direct DSP nodes in the same insert chain as VST3 slots (max
// 16, interleaved in chain order), not VST3 modules: no scan, no
// helper process, no classId, no blacklist. They load instantly,
// report exactly 0 samples latency (minimum-phase IIR +
// feedforward dynamics, no lookahead / oversampling / delay),
// and can never fail. Idle/bypassed slots drop the processor
// entirely, like VST3 unload. `process` is realtime-safe: no
// allocation, locking, IO or logging; parameter changes are
// smoothed with bounded cost. There is no fixed strip/bus gate:
// gating happens only where a gate insert sits in the chain.
// Signal order: input -> input preamp -> insert chain (built-in
// and VST3 mixed) -> mute/fader -> output preamp -> master.
// Send tap points are defined in the project docs and are not
// modelled in this engine.
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BuiltinKind {
    Eq,
    Compressor,
    Gate,
    Gain,
}

/// -inf sentinel shared by gate range and gain: at (or below) this
/// dB value the applied gain is exactly 0, not db_to_gain(-90).
/// The editor knobs bottom out here and display -∞; the profile
/// model mirrors it as BUILTIN_MINUS_INF_DB in Types.ts.
pub const BUILTIN_MINUS_INF_DB: f32 = -90.0;
/// Top of the built-in gain knob.
pub const BUILTIN_GAIN_MAX_DB: f32 = 48.0;

/// Linear gain for a built-in dB value with the -inf sentinel.
fn builtin_gain(db: f32) -> f32 {
    if db <= BUILTIN_MINUS_INF_DB {
        0.0
    } else {
        db_to_gain(db)
    }
}

impl BuiltinKind {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "eq" => Some(Self::Eq),
            "compressor" => Some(Self::Compressor),
            "gate" => Some(Self::Gate),
            "gain" => Some(Self::Gain),
            _ => None,
        }
    }

    #[cfg(test)]
    pub fn as_name(self) -> &'static str {
        match self {
            Self::Eq => "eq",
            Self::Compressor => "compressor",
            Self::Gate => "gate",
            Self::Gain => "gain",
        }
    }
}

/// Clamp to a safe range, substituting `fallback` for non-finite input
/// (profile JSON is user-editable, so never trust raw values).
fn clamp_finite(value: f32, min: f32, max: f32, fallback: f32) -> f32 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        fallback
    }
}

/// Filter frequency clamp: 10 Hz..20 kHz and always below Nyquist.
fn clamp_freq(value: f32, fallback: f32) -> f32 {
    clamp_finite(value, 10.0, 20_000.0, fallback).min(SAMPLE_RATE as f32 * 0.49)
}

fn flush_denormal(value: f32) -> f32 {
    if value.is_finite() && value.abs() >= 1e-20 {
        value
    } else {
        0.0
    }
}

/// Bound filter state so extreme settings stay finite instead of
/// overflowing to inf/NaN; far above any sane audio level.
fn flush_state(value: f32) -> f32 {
    if value.is_finite() {
        if value.abs() < 1e-20 {
            0.0
        } else {
            value.clamp(-1e6, 1e6)
        }
    } else {
        0.0
    }
}

/// Per-frame one-pole smoothing coefficient (~5 ms time constant at
/// 48 kHz) for coefficients and gains: zipper-free, bounded cost.
const PARAM_SMOOTH: f32 = 0.0042;

/// One frame of one-pole smoothing toward `target`, snapping
/// when the remaining step is inaudibly small OR when f32
/// rounding stalls the recurrence (step below half an ulp).
/// The stall is not theoretical: smoothing a low-pass from
/// 20 kHz to 20 Hz froze a1 1.4e-5 short of target forever,
/// which at that cutoff is a permanent -6.1 dB DC error
/// (measured 0.2467 for DC 0.5, never settling, fast paths
/// never re-engaging). Snapping the stalled remainder moves
/// the output by ~1e-5, far below audibility, and lands on
/// the exact target coefficients.
fn smooth_toward(current: f32, target: f32) -> f32 {
    if current == target {
        return target;
    }
    let next = current + (target - current) * PARAM_SMOOTH;
    if next == current || (target - next).abs() < 1e-7 {
        target
    } else {
        next
    }
}
/// Clip indicator hold time (frames): long enough for the meter
/// event rate to observe it, then it clears by itself.
const CLIP_HOLD_FRAMES: usize = SAMPLE_RATE as usize / 2;

/// EQ section type codes (profile `sectionNType` values).
pub const EQ_TYPE_HIGH_PASS: u8 = 0;
pub const EQ_TYPE_PEAKING: u8 = 1;
pub const EQ_TYPE_LOW_PASS: u8 = 2;

/// One EQ section. `gain_db` applies only to peaking sections and
/// `slope` (12 or 24 dB/oct) only to high-pass / low-pass sections;
/// the inapplicable value is kept but ignored, so switching type
/// back restores it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqSectionParams {
    /// 0 = high-pass, 1 = peaking, 2 = low-pass.
    pub filter_type: u8,
    pub enabled: bool,
    pub freq: f32,
    pub gain_db: f32,
    pub q: f32,
    pub slope: u8,
}

/// Built-in EQ parameters: exactly 3 sections in series, each
/// independently high-pass, peaking or low-pass (any combination,
/// e.g. three peaking sections). Defaults are high-pass -> peaking
/// -> low-pass with only the peaking section enabled.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqParams {
    pub sections: [EqSectionParams; 3],
    pub output_trim_db: f32,
}

impl Default for EqParams {
    fn default() -> Self {
        let section = |filter_type: u8, enabled: bool, freq: f32| EqSectionParams {
            filter_type,
            enabled,
            freq,
            gain_db: 0.0,
            q: 0.707,
            slope: 12,
        };
        Self {
            sections: [
                section(EQ_TYPE_HIGH_PASS, false, 80.0),
                section(EQ_TYPE_PEAKING, true, 1000.0),
                section(EQ_TYPE_LOW_PASS, false, 18_000.0),
            ],
            output_trim_db: 0.0,
        }
    }
}

impl EqParams {
    pub fn sanitized(mut self) -> Self {
        let defaults = Self::default();
        for (section, fallback) in self.sections.iter_mut().zip(defaults.sections.iter()) {
            if section.filter_type > EQ_TYPE_LOW_PASS {
                section.filter_type = fallback.filter_type;
            }
            section.freq = clamp_freq(section.freq, fallback.freq);
            section.gain_db = clamp_finite(section.gain_db, -24.0, 24.0, 0.0);
            section.q = clamp_finite(section.q, 0.1, 18.0, 0.707);
            section.slope = if section.slope >= 24 { 24 } else { 12 };
        }
        self.output_trim_db = clamp_finite(self.output_trim_db, -24.0, 24.0, 0.0);
        self
    }
}

/// Built-in compressor parameters: detector (peak/RMS), threshold,
/// ratio, knee, attack, release and makeup only.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CompressorParams {
    /// false = peak detector, true = RMS detector.
    pub rms: bool,
    pub threshold_db: f32,
    pub ratio: f32,
    pub knee_db: f32,
    pub attack_ms: f32,
    pub release_ms: f32,
    pub makeup_db: f32,
}

impl Default for CompressorParams {
    fn default() -> Self {
        Self {
            rms: false,
            threshold_db: -18.0,
            ratio: 3.0,
            knee_db: 6.0,
            attack_ms: 10.0,
            release_ms: 120.0,
            makeup_db: 0.0,
        }
    }
}

impl CompressorParams {
    pub fn sanitized(mut self) -> Self {
        let defaults = Self::default();
        self.threshold_db = clamp_finite(self.threshold_db, -60.0, 0.0, defaults.threshold_db);
        self.ratio = clamp_finite(self.ratio, 1.0, 20.0, defaults.ratio);
        self.knee_db = clamp_finite(self.knee_db, 0.0, 24.0, defaults.knee_db);
        self.attack_ms = clamp_finite(self.attack_ms, 1.0, 300.0, defaults.attack_ms);
        self.release_ms = clamp_finite(self.release_ms, 1.0, 1000.0, defaults.release_ms);
        self.makeup_db = clamp_finite(self.makeup_db, -24.0, 24.0, 0.0);
        self
    }
}

/// Built-in gate insert parameters. `range_db` is the floor
/// attenuation while closed (-60 dB default; 0 would make the
/// gate transparent; BUILTIN_MINUS_INF_DB is -inf, exact
/// silence while closed).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GateParams {
    pub threshold_db: f32,
    /// Opening time once the detector crosses the threshold.
    pub attack_ms: f32,
    /// Time the gate stays open after the detector falls below
    /// the close threshold.
    pub hold_ms: f32,
    /// Closing time after hold expires.
    pub release_ms: f32,
    /// Closed-state gain in dB (<= 0).
    pub range_db: f32,
}

impl Default for GateParams {
    fn default() -> Self {
        Self {
            threshold_db: -45.0,
            attack_ms: 2.0,
            hold_ms: 100.0,
            release_ms: 150.0,
            range_db: -60.0,
        }
    }
}

impl GateParams {
    pub fn sanitized(mut self) -> Self {
        let defaults = Self::default();
        self.threshold_db = clamp_finite(self.threshold_db, -90.0, 0.0, defaults.threshold_db);
        self.attack_ms = clamp_finite(self.attack_ms, 0.1, 500.0, defaults.attack_ms);
        self.hold_ms = clamp_finite(self.hold_ms, 0.0, 2000.0, defaults.hold_ms);
        self.release_ms = clamp_finite(self.release_ms, 1.0, 2000.0, defaults.release_ms);
        self.range_db = clamp_finite(self.range_db, BUILTIN_MINUS_INF_DB, 0.0, defaults.range_db);
        self
    }
}

/// Built-in gain insert parameters: plain gain
/// (BUILTIN_MINUS_INF_DB = -inf exact silence to +48 dB, 0 dB
/// transparent) followed by an integrated limiter section
/// (off by default so existing gain slots stay transparent;
/// migrated former-limiter slots enable it). Attack/release
/// are milliseconds (attack min 0.01 ms, release min 1 ms;
/// Gate 3 unified on ms). No true-peak mode (removed
/// 2026-12-15).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GainParams {
    pub gain_db: f32,
    pub limiter_enabled: bool,
    pub limiter_ceiling_db: f32,
    pub limiter_threshold_db: f32,
    /// 0.01..=100 ms.
    pub limiter_attack_ms: f32,
    /// 1..=1000 ms.
    pub limiter_release_ms: f32,
}

impl Default for GainParams {
    fn default() -> Self {
        Self {
            gain_db: 0.0,
            limiter_enabled: false,
            limiter_ceiling_db: -1.0,
            limiter_threshold_db: -3.0,
            limiter_attack_ms: 0.01,
            limiter_release_ms: 100.0,
        }
    }
}

impl GainParams {
    pub fn sanitized(mut self) -> Self {
        let defaults = Self::default();
        self.gain_db = clamp_finite(
            self.gain_db,
            BUILTIN_MINUS_INF_DB,
            BUILTIN_GAIN_MAX_DB,
            defaults.gain_db,
        );
        self.limiter_ceiling_db =
            clamp_finite(self.limiter_ceiling_db, -12.0, 0.0, defaults.limiter_ceiling_db);
        self.limiter_threshold_db = clamp_finite(
            self.limiter_threshold_db,
            -24.0,
            0.0,
            defaults.limiter_threshold_db,
        );
        self.limiter_attack_ms = clamp_finite(
            self.limiter_attack_ms,
            0.01,
            100.0,
            defaults.limiter_attack_ms,
        );
        self.limiter_release_ms = clamp_finite(
            self.limiter_release_ms,
            1.0,
            1000.0,
            defaults.limiter_release_ms,
        );
        self
    }

    /// Limiter output cap in dBFS: lower of ceiling and threshold.
    pub fn limiter_cap_db(&self) -> f32 {
        self.limiter_ceiling_db.min(self.limiter_threshold_db)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum BuiltinParams {
    Eq(EqParams),
    Compressor(CompressorParams),
    Gate(GateParams),
    Gain(GainParams),
}

impl BuiltinParams {
    #[cfg(test)]
    pub fn default_for(kind: BuiltinKind) -> Self {
        match kind {
            BuiltinKind::Eq => Self::Eq(EqParams::default()),
            BuiltinKind::Compressor => Self::Compressor(CompressorParams::default()),
            BuiltinKind::Gate => Self::Gate(GateParams::default()),
            BuiltinKind::Gain => Self::Gain(GainParams::default()),
        }
    }

    #[cfg(test)]
    pub fn kind(&self) -> BuiltinKind {
        match self {
            Self::Eq(_) => BuiltinKind::Eq,
            Self::Compressor(_) => BuiltinKind::Compressor,
            Self::Gate(_) => BuiltinKind::Gate,
            Self::Gain(_) => BuiltinKind::Gain,
        }
    }

    pub fn sanitized(self) -> Self {
        match self {
            Self::Eq(params) => Self::Eq(params.sanitized()),
            Self::Compressor(params) => Self::Compressor(params.sanitized()),
            Self::Gate(params) => Self::Gate(params.sanitized()),
            Self::Gain(params) => Self::Gain(params.sanitized()),
        }
    }
}

/// RBJ Audio EQ Cookbook biquad coefficients, normalized to a0 = 1.
#[derive(Clone, Copy, Debug, PartialEq)]
struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl BiquadCoeffs {
    const IDENTITY: Self = Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FilterKind {
    HighPass,
    LowPass,
    Peaking,
}

fn rbj_coeffs(kind: FilterKind, freq: f32, gain_db: f32, q: f32) -> BiquadCoeffs {
    let freq = clamp_freq(freq, 1000.0);
    let q = clamp_finite(q, 0.1, 18.0, 0.707);
    let w0 = 2.0 * std::f32::consts::PI * freq / SAMPLE_RATE as f32;
    let (sin_w0, cos_w0) = w0.sin_cos();
    let alpha = sin_w0 / (2.0 * q);
    let a_amp = 10f32.powf(clamp_finite(gain_db, -24.0, 24.0, 0.0) / 40.0);
    let (b0, b1, b2, a0, a1, a2) = match kind {
        FilterKind::HighPass => (
            (1.0 + cos_w0) / 2.0,
            -(1.0 + cos_w0),
            (1.0 + cos_w0) / 2.0,
            1.0 + alpha,
            -2.0 * cos_w0,
            1.0 - alpha,
        ),
        FilterKind::LowPass => (
            (1.0 - cos_w0) / 2.0,
            1.0 - cos_w0,
            (1.0 - cos_w0) / 2.0,
            1.0 + alpha,
            -2.0 * cos_w0,
            1.0 - alpha,
        ),
        FilterKind::Peaking => (
            1.0 + alpha * a_amp,
            -2.0 * cos_w0,
            1.0 - alpha * a_amp,
            1.0 + alpha / a_amp,
            -2.0 * cos_w0,
            1.0 - alpha / a_amp,
        ),
    };
    if a0.is_finite() && a0.abs() > 1e-12 {
        BiquadCoeffs { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
    } else {
        BiquadCoeffs::IDENTITY
    }
}

/// Peak magnitude (dB, >= 0) of one high-pass / low-pass EQ
/// section: the resonance above the passband. At the cutoff the
/// gain is exactly Q by construction (12 dB/oct single biquad,
/// 24 dB/oct Butterworth pair scaled by sqrt(Q / 0.7071)), and
/// the peak sits slightly higher -- Q 18 peaks at +25.1 dB, Q 1
/// at +1.2 dB (12 dB/oct) / +1.8 dB (24). The feedback /
/// self-capture static cap counted only peaking boosts and the
/// trim, so a high-Q high-pass on a render-loopback input was
/// booked as 0 dB while actually adding up to +25 dB per
/// section at resonance: the -12 dB loop guarantee could be
/// defeated by the EQ alone, no external plug-in needed.
///
/// RBJ biquads are the bilinear transform of the analog
/// prototype, so the peak VALUE is the analog peak (only its
/// frequency warps); maximise the analog magnitude directly
/// (unimodal in log frequency, golden section, no trig). The
/// low-pass is the mirror image and peaks identically.
/// Q <= 0.7071 has no resonance: exactly 0, so default sections
/// cost nothing and book nothing.
pub(crate) fn eq_resonance_peak_db(q: f32, slope: u8) -> f32 {
    let q = clamp_finite(q, 0.1, 18.0, 0.707);
    if q <= 0.7071 {
        return 0.0;
    }
    let stages: [f64; 2] = if slope >= 24 {
        let scale = (q as f64 / 0.7071).sqrt();
        [0.5412 * scale, 1.3065 * scale]
    } else {
        [q as f64, 0.0]
    };
    let magnitude = |log10_x: f64| -> f64 {
        let x = 10f64.powf(log10_x);
        let x2 = x * x;
        let mut gain = 1.0f64;
        for stage_q in stages {
            if stage_q > 0.0 {
                gain *= x2 / ((1.0 - x2).powi(2) + (x / stage_q).powi(2)).sqrt();
            }
        }
        gain
    };
    // High-pass peak at or above the cutoff; the passband (1.0)
    // is the floor when the peak runs off to infinity as
    // Q approaches 0.7071 from above.
    let (mut low, mut high) = (0.0f64, 1.5f64);
    let ratio = (5.0f64.sqrt() - 1.0) / 2.0;
    let mut a = high - ratio * (high - low);
    let mut b = low + ratio * (high - low);
    let (mut fa, mut fb) = (magnitude(a), magnitude(b));
    for _ in 0..64 {
        if fa < fb {
            low = a;
            a = b;
            fa = fb;
            b = low + ratio * (high - low);
            fb = magnitude(b);
        } else {
            high = b;
            b = a;
            fb = fa;
            a = high - ratio * (high - low);
            fa = magnitude(a);
        }
    }
    let peak = magnitude((low + high) / 2.0).max(1.0);
    (20.0 * peak.log10()) as f32
}

/// Direct Form II transposed stereo biquad, identical coefficients per
/// channel. Coefficients smooth toward the target each frame (bounded
/// cost, no zipper noise); the first target snaps so a freshly loaded
/// instance is immediately exact. Minimum phase, zero added latency.
#[derive(Clone, Copy)]
struct Biquad {
    coeffs: BiquadCoeffs,
    target: BiquadCoeffs,
    z1: [f32; 2],
    z2: [f32; 2],
    initialized: bool,
    /// Cached settled-identity-transfer flag (see process_frame).
    passthrough: bool,
}

impl Default for Biquad {
    fn default() -> Self {
        Self {
            coeffs: BiquadCoeffs::IDENTITY,
            target: BiquadCoeffs::IDENTITY,
            z1: [0.0; 2],
            z2: [0.0; 2],
            initialized: false,
            passthrough: true,
        }
    }
}

impl Biquad {
    fn set_target(&mut self, target: BiquadCoeffs) {
        self.target = target;
        if !self.initialized {
            self.coeffs = target;
            self.initialized = true;
        }
        self.refresh_passthrough();
    }

    fn refresh_passthrough(&mut self) {
        self.passthrough = self.coeffs == self.target
            && self.coeffs.b0 == 1.0
            && self.coeffs.b1 == self.coeffs.a1
            && self.coeffs.b2 == self.coeffs.a2
            && self.z1 == [0.0; 2]
            && self.z2 == [0.0; 2];
    }

    fn process_frame(&mut self, input: [f32; 2]) -> [f32; 2] {
        // Settled identity transfer (disabled section, or peaking
        // at 0 dB where b == a) with zero state is exact
        // passthrough: DF2T state stays zero. This is the common
        // case (default EQ) and skips six biquads per frame.
        // Efficiency measured 2026-12-15: 12 default EQs were the
        // dominant silence cost in the engine tick.
        if self.passthrough {
            return [
                flush_denormal(flush_denormal(input[0]).clamp(-64.0, 64.0)),
                flush_denormal(flush_denormal(input[1]).clamp(-64.0, 64.0)),
            ];
        }
        let c = &mut self.coeffs;
        let t = self.target;
        if *c != t {
            // Per-coefficient snap on close/stall (see
            // smooth_toward): the old all-coefficients-within-
            // 1e-7 test could never fire once a1/a2 stalled
            // 1.4e-5 short, leaving low cutoffs permanently
            // mistuned.
            c.b0 = smooth_toward(c.b0, t.b0);
            c.b1 = smooth_toward(c.b1, t.b1);
            c.b2 = smooth_toward(c.b2, t.b2);
            c.a1 = smooth_toward(c.a1, t.a1);
            c.a2 = smooth_toward(c.a2, t.a2);
        }
        let settled = *c == t;
        let mut out = [0.0f32; 2];
        for ch in 0..2 {
            let x = flush_denormal(input[ch]);
            // Bound inter-section level so extreme boosts stay finite;
            // only reachable far beyond 0 dBFS.
            let y = flush_state(c.b0 * x + self.z1[ch]).clamp(-64.0, 64.0);
            self.z1[ch] = flush_state(c.b1 * x - c.a1 * y + self.z2[ch]);
            self.z2[ch] = flush_state(c.b2 * x - c.a2 * y);
            out[ch] = flush_denormal(y);
        }
        if settled && !self.passthrough {
            self.refresh_passthrough();
        }
        out
    }
}

/// One EQ filter chain: [section 1 a, section 1 b, section 2 a,
/// section 2 b, section 3 a, section 3 b]. The b biquad of each
/// section is identity except for 24 dB/oct high-pass / low-pass,
/// where the pair cascades.
#[derive(Clone, Copy)]
struct EqChain {
    sections: [Biquad; 6],
    /// Output trim travelling with this chain: a fade source
    /// keeps the trim it was sounding with, the dry (bypass)
    /// chain is exactly 1.0, and only the live wet chain
    /// smooths toward the trim target.
    trim: f32,
    /// The bypass chain: the raw input, never the
    /// sanitize-clamped wet input. An identity filter chain
    /// on clamped input (plus the clamped blend) landed a
    /// hot Bus sum at 1.5 and settled bypass then stepped
    /// to the raw 2.0 -- measured 0.5000 at both seams, the
    /// exact seam BypassMix's raw dry side already avoids
    /// for every other slot. Settled wet is unchanged: each
    /// wet chain's output is sanitize-clamped exactly as
    /// the whole output was before.
    raw_dry: bool,
}

impl EqChain {
    fn new() -> Self {
        Self { sections: [Biquad::default(); 6], trim: 1.0, raw_dry: false }
    }

    fn dry() -> Self {
        Self { raw_dry: true, ..Self::new() }
    }

    /// One frame as it sounds in a blend: raw (finite-guarded)
    /// for the dry chain, sanitize-clamped for a wet chain.
    fn blend_frame(&mut self, raw: [f32; 2], input: [f32; 2]) -> [f32; 2] {
        if self.raw_dry {
            finite_frame(raw)
        } else {
            let out = self.process_frame(input);
            [sanitize(out[0]), sanitize(out[1])]
        }
    }

    fn process_frame(&mut self, input: [f32; 2]) -> [f32; 2] {
        let mut sample = input;
        for section in self.sections.iter_mut() {
            sample = section.process_frame(sample);
        }
        [sample[0] * self.trim, sample[1] * self.trim]
    }

    fn all_passthrough(&self) -> bool {
        self.sections.iter().all(|section| section.passthrough)
    }
}

/// Crossfade length for every discontinuous switch -- EQ
/// type / enable / slope and manual bypass of any built-in or
/// external slot (10 ms at 48 kHz). Both sides process the
/// current input, so this is a transition, not a lookahead:
/// added latency stays exactly 0 samples.
pub(crate) const SWITCH_FADE_FRAMES: f32 = 480.0;

/// Smoothstep fade weight: zero slope at both ends, so
/// neither seam of a transition has a corner.
fn smoothstep(t: f32) -> f32 {
    t * t * (3.0 - 2.0 * t)
}

/// Finite guard without the sanitize clamp (see BypassMix):
/// a raw side must stay raw, but a non-finite sample must
/// never spread through a blend.
fn finite_frame(frame: [f32; 2]) -> [f32; 2] {
    frame.map(|sample| if sample.is_finite() { sample } else { 0.0 })
}

/// Wet/dry mix for one slot's manual bypass transition.
///
/// Measured before this existed (100 Hz sine 0.5, normal step
/// 0.0065/sample, toggled at a peak): iCOMP (threshold -30 dB,
/// ratio 10) stepped 0.4568 on bypass, a closed iGATE 0.5000
/// both ways, iLIMIT (+12 dB into a -12 dB cap) 0.2488, plain
/// -24 dB gain 0.4685, and an external slot at 0.25 gain
/// 0.3750 (polarity flip 1.0000) -- 38-150x the signal slope,
/// an unmistakable click on every toggle. The EQ got its fade
/// in round 19; everything else switched instantly.
///
/// `wet` is linear-time progress (0 dry, 1 wet) moved one
/// frame at a time toward the current bypass target and
/// smoothstepped for the actual weight, so reversing at any
/// progress (a toggle every 5 ms block, or two toggles with no
/// block between them) is continuous by construction: the
/// weight never jumps, only its direction changes, and the
/// processor has run on current input for every frame it was
/// audible. That is also what keeps the round-17 rule exact:
/// state is dropped when a fade-out settles (and again on
/// unbypass, for parameters changed while bypassed), never
/// frozen for a bypass period and replayed; a fade that never
/// settled was never a bypass period. The dry side is the
/// raw input, not the sanitize-clamped wet input, so a hot
/// Bus sum above the 1.5 clamp fades to exactly the settled
/// bypass signal instead of stepping at the fade end
/// (measured: DC 2.0 through -24 dB gain stepped 1.9054
/// instantly before; a clamped dry would still have stepped
/// 0.5 at the seam).
#[derive(Clone, Copy)]
pub(crate) struct BypassMix {
    wet: f32,
    /// False until the first frame: a load-time bypass/params
    /// sync snaps instead of fading a chain nobody has heard
    /// into the first 10 ms (same rule as the EQ). The chain
    /// runner calls a settled-bypass built-in with every block
    /// (an O(1) return), so a slot loaded bypassed still fades
    /// on the user's first unbypass.
    processed_any: bool,
}

impl BypassMix {
    pub(crate) fn new() -> Self {
        Self { wet: 1.0, processed_any: false }
    }

    /// Mix for a slot already sounding in `bypassed` (an
    /// external instance whose manual toggle the chain sync
    /// just saw; load/attach/fault paths never create one, so
    /// dry can never blend past a visible insert that was
    /// silent a frame earlier).
    pub(crate) fn sounding(bypassed: bool) -> Self {
        Self { wet: Self::target(bypassed), processed_any: true }
    }

    fn target(bypassed: bool) -> f32 {
        if bypassed { 0.0 } else { 1.0 }
    }

    pub(crate) fn active(&self, bypassed: bool) -> bool {
        self.wet != Self::target(bypassed)
    }

    pub(crate) fn note_processed(&mut self, frames: usize) {
        if frames > 0 {
            self.processed_any = true;
        }
    }

    /// Register a bypass change (the caller checked it is one).
    /// Returns true when the processor must drop its signal
    /// state: a load-time snap, or an unbypass from settled
    /// bypass, which must sound like a fresh insert with the
    /// current settings. A mid-fade reversal drops nothing --
    /// the state ran on current input throughout.
    fn switch(&mut self, bypassed: bool) -> bool {
        if !self.processed_any {
            self.wet = Self::target(bypassed);
            return true;
        }
        !bypassed && self.wet == 0.0
    }

    /// Track stopped being processed: no fade may sound on
    /// return, in either direction.
    fn snap(&mut self, bypassed: bool) {
        self.wet = Self::target(bypassed);
    }

    /// Advance one frame toward the target; returns the wet
    /// weight for that frame (smoothstep: zero slope at both
    /// ends, so neither seam has a corner).
    pub(crate) fn advance(&mut self, bypassed: bool) -> f32 {
        let target = Self::target(bypassed);
        if self.wet < target {
            self.wet = (self.wet + 1.0 / SWITCH_FADE_FRAMES).min(target);
        } else if self.wet > target {
            self.wet = (self.wet - 1.0 / SWITCH_FADE_FRAMES).max(target);
        }
        self.weight()
    }

    /// Current wet weight without advancing (reporting).
    fn weight(&self) -> f32 {
        smoothstep(self.wet)
    }
}

/// One frame of a bypass transition: raw dry (finite-guarded,
/// never clamp-sanitized -- see BypassMix) against the wet
/// frame exactly as the processor produced it. Settled weights
/// return the untouched side, so settled wet is bit-identical
/// to the pre-fade processor and the fade's last frame is
/// bit-identical to settled bypass.
pub(crate) fn mix_bypass_frame(dry: [f32; 2], wet: [f32; 2], wet_weight: f32) -> [f32; 2] {
    if wet_weight >= 1.0 {
        return wet;
    }
    let dry = finite_frame(dry);
    if wet_weight <= 0.0 {
        return dry;
    }
    [
        dry[0] * (1.0 - wet_weight) + wet[0] * wet_weight,
        dry[1] * (1.0 - wet_weight) + wet[1] * wet_weight,
    ]
}

/// Built-in EQ: 3 sections in series, each high-pass, peaking or
/// low-pass, plus output trim. Disabled sections are identity.
/// Frequency, gain and Q changes smooth the biquad coefficients
/// per frame with state preserved. Every discontinuous change --
/// type / enable / slope switch AND bypass / unbypass (dry is
/// just the identity chain) -- instead crossfades over 10 ms
/// from the exact blend currently sounding to the new chain:
/// interpolating coefficients between filter types can pass
/// through a high-gain resonance, while a crossfade is bounded
/// by the endpoint responses. Measured before this unification
/// (100 Hz sine 0.5, normal step 0.0065/sample): a single
/// structural switch was already click-free (0.0065), but
/// bypass stepped 0.357 and a second switch one 5 ms block
/// into a fade stepped 0.136, because the old code dropped the
/// sounding blend and kept only the newest chain. Capturing the
/// blend as weighted sources makes re-switches at any fade
/// progress continuous. Both sides process the current input,
/// so this adds no delay: latency stays exactly 0 samples, the
/// 10 ms is a transition, not a lookahead. Only the sections a
/// switch actually changes start fresh; unchanged sections keep
/// their state, so toggling one section (or retyping a disabled
/// one) never dips the rest of the chain.
pub struct BuiltinEq {
    params: EqParams,
    /// Destination chain: the wet chain, or the identity chain
    /// while bypassed.
    chain: EqChain,
    /// Weighted chains whose blend was sounding when the current
    /// fade began (empty when settled; weights sum to 1).
    fade_sources: Vec<(EqChain, f32)>,
    fade_progress: f32,
    trim_target: f32,
    bypassed: bool,
    clip_hold_frames: usize,
    /// False until the first frame: transitions before any audio
    /// (load-time bypass/params sync) snap instead of fading a
    /// chain nobody has heard into the first 10 ms.
    processed_any: bool,
}

impl BuiltinEq {
    pub fn new(params: EqParams) -> Self {
        let mut eq = Self {
            params: params.sanitized(),
            chain: EqChain::new(),
            fade_sources: Vec::new(),
            fade_progress: 1.0,
            trim_target: 1.0,
            bypassed: false,
            clip_hold_frames: 0,
            processed_any: false,
        };
        eq.retarget();
        eq.chain.trim = eq.trim_target;
        eq
    }

    pub fn set_params(&mut self, params: EqParams) {
        let params = params.sanitized();
        // Audibly structural per section; continuous parameters
        // (freq / gain / Q / trim) just move coefficient targets.
        // A disabled section's type/slope and a peaking section's
        // slope sound like nothing, so changing them must not
        // fade or reset anything (measured: retyping a disabled
        // section dipped an active 50 Hz low-pass by 0.068 on a
        // 0.5 sine under the old whole-chain reset).
        let structural = [0, 1, 2].map(|index| {
            let old = &self.params.sections[index];
            let new = &params.sections[index];
            old.enabled != new.enabled
                || (old.enabled
                    && new.enabled
                    && (old.filter_type != new.filter_type
                        || (old.slope != new.slope
                            && new.filter_type != EQ_TYPE_PEAKING)))
        });
        self.params = params;
        self.trim_target = db_to_gain(params.output_trim_db);
        if self.bypassed {
            // The identity chain stays; unbypass rebuilds the wet
            // chain fresh from these params and fades to it.
            return;
        }
        if structural.iter().any(|changed| *changed) {
            // Unchanged sections keep state and coefficients;
            // changed ones start fresh and snap in retarget().
            let mut chain = self.chain;
            for (index, changed) in structural.iter().enumerate() {
                if *changed {
                    chain.sections[index * 2] = Biquad::default();
                    chain.sections[index * 2 + 1] = Biquad::default();
                }
            }
            self.begin_fade(chain);
        }
        self.retarget();
    }

    /// Bypass / unbypass as a fade to the identity chain / a
    /// fresh wet chain. The pre-bypass state only ever sounds
    /// inside the 10 ms fade-out, processed on current input;
    /// once the fade ends it is dropped, so the round-17 rule
    /// (frozen state never replays after a bypass period) holds
    /// by construction instead of by reset.
    pub fn set_bypassed(&mut self, bypassed: bool) {
        if self.bypassed == bypassed {
            return;
        }
        self.bypassed = bypassed;
        self.clip_hold_frames = 0;
        if bypassed {
            self.begin_fade(EqChain::dry());
        } else {
            self.begin_fade(EqChain::new());
            self.retarget();
            self.chain.trim = self.trim_target;
        }
    }

    /// True while a bypass fade-out still has frames to sound;
    /// the chain runner must keep processing a bypassed EQ
    /// until this clears.
    pub fn fade_active(&self) -> bool {
        !self.fade_sources.is_empty()
    }

    /// Drop every piece of signal state (track stopped being
    /// processed): fresh chain for the current params/bypass,
    /// no fade, so a returning track never replays a frozen
    /// tail.
    pub fn reset_signal_state(&mut self) {
        self.fade_sources.clear();
        self.fade_progress = 1.0;
        self.clip_hold_frames = 0;
        if self.bypassed {
            // Still the raw dry chain, so the first unbypass
            // after a return fades from what is sounding.
            self.chain = EqChain::dry();
        } else {
            self.chain = EqChain::new();
            self.retarget();
            self.chain.trim = self.trim_target;
        }
    }

    /// Start a 10 ms fade from the exact blend sounding now to
    /// `destination`. Mid-fade, the blend is the weighted sources
    /// plus the old destination at its current weight; freezing
    /// those weights is what makes a re-switch continuous.
    /// Weights decay geometrically under block-rate re-switches,
    /// so pruning below 5e-4 (a <=5e-4 output step) and capping
    /// at 6 sources bounds the cost without an audible seam.
    fn begin_fade(&mut self, destination: EqChain) {
        if !self.processed_any {
            self.chain = destination;
            self.fade_sources.clear();
            self.fade_progress = 1.0;
            return;
        }
        let mut sources = std::mem::take(&mut self.fade_sources);
        if sources.is_empty() {
            sources.push((self.chain, 1.0));
        } else {
            let t = self.fade_progress;
            let weight = t * t * (3.0 - 2.0 * t);
            for (_, source_weight) in sources.iter_mut() {
                *source_weight *= 1.0 - weight;
            }
            sources.push((self.chain, weight));
        }
        sources.retain(|(_, weight)| *weight > 5e-4);
        while sources.len() > 6 {
            let smallest = sources
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, b)| a.1.total_cmp(&b.1))
                .map(|(index, _)| index)
                .unwrap_or(0);
            sources.remove(smallest);
        }
        let total: f32 = sources.iter().map(|(_, weight)| weight).sum();
        if total > 0.0 {
            for (_, weight) in sources.iter_mut() {
                *weight /= total;
            }
        }
        self.fade_sources = sources;
        self.fade_progress = 0.0;
        self.chain = destination;
    }

    fn retarget(&mut self) {
        let p = self.params;
        for (index, section) in p.sections.iter().enumerate() {
            // 24 dB/oct: two cascaded biquads forming the
            // Butterworth pair (0.5412 / 1.3065) at Q 0.707, with
            // stage Qs scaled by sqrt(Q / 0.707) so the pair's
            // gain at the cutoff stays Q (not Q squared);
            // 12 dB/oct: one biquad at the section Q
            // plus identity. Peaking ignores slope and uses the
            // first biquad only; high-pass / low-pass ignore gain.
            let targets = if !section.enabled {
                [BiquadCoeffs::IDENTITY, BiquadCoeffs::IDENTITY]
            } else {
                match section.filter_type {
                    EQ_TYPE_PEAKING => [
                        rbj_coeffs(FilterKind::Peaking, section.freq, section.gain_db, section.q),
                        BiquadCoeffs::IDENTITY,
                    ],
                    EQ_TYPE_LOW_PASS => Self::slope_targets(FilterKind::LowPass, section),
                    _ => Self::slope_targets(FilterKind::HighPass, section),
                }
            };
            self.chain.sections[index * 2].set_target(targets[0]);
            self.chain.sections[index * 2 + 1].set_target(targets[1]);
        }
        self.trim_target = db_to_gain(p.output_trim_db);
    }

    fn slope_targets(kind: FilterKind, section: &EqSectionParams) -> [BiquadCoeffs; 2] {
        if section.slope >= 24 {
            let scale = (section.q / 0.7071).sqrt();
            [
                rbj_coeffs(kind, section.freq, 0.0, 0.5412 * scale),
                rbj_coeffs(kind, section.freq, 0.0, 1.3065 * scale),
            ]
        } else {
            [rbj_coeffs(kind, section.freq, 0.0, section.q), BiquadCoeffs::IDENTITY]
        }
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        if !interleaved_stereo.is_empty() {
            self.processed_any = true;
        }
        if self.bypassed && self.fade_sources.is_empty() {
            // Settled bypass: exact dry, untouched.
            self.clip_hold_frames = 0;
            return;
        }
        // Whole-chain passthrough (default EQ): only sanitize,
        // trim and clip detection remain, identical per sample.
        if self.fade_sources.is_empty()
            && self.chain.all_passthrough()
            && self.chain.trim == self.trim_target
        {
            let trim = self.chain.trim;
            for frame in interleaved_stereo.chunks_exact_mut(2) {
                let out = [sanitize(frame[0]) * trim, sanitize(frame[1]) * trim];
                if out[0].abs() > 1.0 || out[1].abs() > 1.0 {
                    self.clip_hold_frames = CLIP_HOLD_FRAMES;
                } else if self.clip_hold_frames > 0 {
                    self.clip_hold_frames -= 1;
                }
                frame[0] = sanitize(out[0]);
                frame[1] = sanitize(out[1]);
            }
            return;
        }
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let raw = [frame[0], frame[1]];
            let input = [sanitize(frame[0]), sanitize(frame[1])];
            if !self.bypassed {
                self.chain.trim = smooth_toward(self.chain.trim, self.trim_target);
            }
            // Per-chain clamp (blend_frame), not a clamp on the
            // blend: settled wet is bit-identical, and a fade
            // to or from raw dry can actually reach the raw
            // level instead of stepping at the 1.5 seam. A
            // hot wet-to-wet fade now blends the two clamped
            // sides it would settle on, never a clamped sum
            // of unclamped sides.
            let mut sample = self.chain.blend_frame(raw, input);
            if !self.fade_sources.is_empty() {
                self.fade_progress =
                    (self.fade_progress + 1.0 / SWITCH_FADE_FRAMES).min(1.0);
                let weight = smoothstep(self.fade_progress);
                if self.fade_progress >= 1.0 {
                    // Exact destination on the last frame.
                    self.fade_sources.clear();
                } else {
                    let mut faded = [0.0f32; 2];
                    for (source, source_weight) in self.fade_sources.iter_mut() {
                        let out = source.blend_frame(raw, input);
                        faded[0] += out[0] * *source_weight;
                        faded[1] += out[1] * *source_weight;
                    }
                    sample = [
                        faded[0] * (1.0 - weight) + sample[0] * weight,
                        faded[1] * (1.0 - weight) + sample[1] * weight,
                    ];
                }
            }
            if self.bypassed {
                self.clip_hold_frames = 0;
            } else if sample[0].abs() > 1.0 || sample[1].abs() > 1.0 {
                self.clip_hold_frames = CLIP_HOLD_FRAMES;
            } else if self.clip_hold_frames > 0 {
                self.clip_hold_frames -= 1;
            }
            // No final clamp: every side of the blend was
            // already bounded (wet) or is the raw dry signal.
            frame[0] = sample[0];
            frame[1] = sample[1];
        }
    }

    pub fn gain_reduction_db(&self) -> f32 {
        0.0
    }

    pub fn clip(&self) -> bool {
        self.clip_hold_frames > 0
    }
}

/// Soft-knee gain computer: gain reduction in dB (<= 0) for a
/// detector level. Smooth quadratic transition across the knee.
fn soft_knee_gain_reduction_db(level_db: f32, threshold_db: f32, ratio: f32, knee_db: f32) -> f32 {
    let over = level_db - threshold_db;
    let slope = 1.0 / ratio.max(1.0) - 1.0;
    if knee_db <= 0.0 {
        if over <= 0.0 {
            0.0
        } else {
            over * slope
        }
    } else if 2.0 * over < -knee_db {
        0.0
    } else if 2.0 * over.abs() <= knee_db {
        slope * (over + knee_db / 2.0).powi(2) / (2.0 * knee_db)
    } else {
        over * slope
    }
}

fn envelope_coeff(time_ms: f32) -> f32 {
    let frames = (time_ms / 1000.0 * SAMPLE_RATE as f32).max(1.0);
    1.0 - (-1.0f32 / frames).exp()
}

/// Sub-sample envelope coefficient for millisecond times below
/// one frame (iLIMIT attack min 0.01 ms = 0.48 frames at
/// 48 kHz): unlike `envelope_coeff`, which floors at one
/// frame, this keeps the true time constant.
fn envelope_coeff_subsample_ms(time_ms: f32) -> f32 {
    let frames = (time_ms / 1000.0 * SAMPLE_RATE as f32).max(0.001);
    1.0 - (-1.0f32 / frames).exp()
}

/// Built-in compressor: feedforward, stereo-linked peak or RMS
/// detector on the input itself, soft knee, attack / release
/// smoothing on the gain reduction itself (which also bounds
/// threshold/ratio/knee changes), smoothed makeup. Zero latency:
/// no lookahead.
pub struct BuiltinCompressor {
    params: CompressorParams,
    gain_reduction_db: f32,
    rms_mean_square: f32,
    makeup_gain: f32,
    makeup_target: f32,
    bypassed: bool,
    fade: BypassMix,
    clip_hold_frames: usize,
}

impl BuiltinCompressor {
    pub fn new(params: CompressorParams) -> Self {
        let mut comp = Self {
            params: params.sanitized(),
            gain_reduction_db: 0.0,
            rms_mean_square: 0.0,
            makeup_gain: 1.0,
            makeup_target: 1.0,
            bypassed: false,
            fade: BypassMix::new(),
            clip_hold_frames: 0,
        };
        comp.retarget();
        comp.makeup_gain = comp.makeup_target;
        comp
    }

    pub fn set_params(&mut self, params: CompressorParams) {
        self.params = params.sanitized();
        self.retarget();
    }

    fn retarget(&mut self) {
        self.makeup_target = db_to_gain(self.params.makeup_db);
    }

    pub fn set_bypassed(&mut self, bypassed: bool) {
        if self.bypassed == bypassed {
            return;
        }
        self.bypassed = bypassed;
        if self.fade.switch(bypassed) {
            self.drop_signal_state();
        }
    }

    fn drop_signal_state(&mut self) {
        self.gain_reduction_db = 0.0;
        self.rms_mean_square = 0.0;
        self.makeup_gain = self.makeup_target;
        self.clip_hold_frames = 0;
    }

    pub fn reset_signal_state(&mut self) {
        self.drop_signal_state();
        self.fade.snap(self.bypassed);
    }

    pub fn fade_active(&self) -> bool {
        self.fade.active(self.bypassed)
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        self.fade.note_processed(interleaved_stereo.len());
        if self.bypassed && !self.fade_active() {
            return;
        }
        let p = self.params;
        let attack = envelope_coeff(p.attack_ms);
        let release = envelope_coeff(p.release_ms);
        // Fixed ~10 ms RMS averaging window; attack/release then shape
        // the gain reduction, same as the peak path.
        let rms_coeff = envelope_coeff(10.0);
        // Below the knee the gain computer returns exactly 0 dB;
        // compare in the linear domain and skip log10 per frame
        // (the common below-threshold / silence case).
        let knee_floor_level = db_to_gain(p.threshold_db - p.knee_db.abs() / 2.0);
        // Exact-silence block: advance detector/GR/makeup state
        // analytically instead of per frame. Output stays zero;
        // state evolution matches the per-frame recurrence. In RMS
        // mode a residual mean-square still above the knee would
        // keep producing gain reduction on the normal path, so
        // that state must not take this shortcut.
        // Never on a fade: the transition is time-based, so a
        // silent block must still spend its fade frames (and a
        // settled fade-out drop its state) instead of stalling
        // half-wet until signal returns.
        if !self.fade_active()
            && interleaved_stereo.iter().all(|sample| *sample == 0.0)
            && (!p.rms || self.rms_mean_square.sqrt() <= knee_floor_level)
        {
            let frames = (interleaved_stereo.len() / 2) as i32;
            self.rms_mean_square = flush_denormal(
                self.rms_mean_square * (1.0 - rms_coeff).powi(frames),
            )
            .max(0.0);
            self.gain_reduction_db *= (1.0 - release).powi(frames);
            if self.gain_reduction_db.abs() < 1e-6 {
                self.gain_reduction_db = 0.0;
            }
            self.makeup_gain = self.makeup_target
                + (self.makeup_gain - self.makeup_target)
                    * (1.0 - PARAM_SMOOTH).powi(frames);
            if (self.makeup_target - self.makeup_gain).abs() < 1e-7 {
                self.makeup_gain = self.makeup_target;
            }
            self.clip_hold_frames = self
                .clip_hold_frames
                .saturating_sub(interleaved_stereo.len() / 2);
            return;
        }
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let raw = [frame[0], frame[1]];
            let dry = [sanitize(frame[0]), sanitize(frame[1])];
            let level = if p.rms {
                let mean_square = (dry[0] * dry[0] + dry[1] * dry[1]) / 2.0;
                self.rms_mean_square += (mean_square - self.rms_mean_square) * rms_coeff;
                self.rms_mean_square = flush_denormal(self.rms_mean_square).max(0.0);
                self.rms_mean_square.sqrt()
            } else {
                dry[0].abs().max(dry[1].abs())
            };
            let target_gr = if level <= knee_floor_level {
                0.0
            } else {
                let level_db = if level > 1e-12 { 20.0 * level.log10() } else { -240.0 };
                soft_knee_gain_reduction_db(level_db, p.threshold_db, p.ratio, p.knee_db)
            };
            let coeff = if target_gr < self.gain_reduction_db { attack } else { release };
            self.gain_reduction_db += (target_gr - self.gain_reduction_db) * coeff;
            if self.gain_reduction_db.abs() < 1e-6 {
                self.gain_reduction_db = 0.0;
            }
            self.makeup_gain += (self.makeup_target - self.makeup_gain) * PARAM_SMOOTH;
            if (self.makeup_target - self.makeup_gain).abs() < 1e-7 {
                self.makeup_gain = self.makeup_target;
            }
            let scale = if self.gain_reduction_db == 0.0 {
                self.makeup_gain
            } else {
                db_to_gain(self.gain_reduction_db) * self.makeup_gain
            };
            let out = [dry[0] * scale, dry[1] * scale];
            if out[0].abs() > 1.0 || out[1].abs() > 1.0 {
                self.clip_hold_frames = CLIP_HOLD_FRAMES;
            } else if self.clip_hold_frames > 0 {
                self.clip_hold_frames -= 1;
            }
            let weight = self.fade.advance(self.bypassed);
            let mixed = mix_bypass_frame(raw, [sanitize(out[0]), sanitize(out[1])], weight);
            frame[0] = mixed[0];
            frame[1] = mixed[1];
        }
        if self.bypassed && !self.fade_active() {
            // Fade-out settled inside this block: the state only
            // ever sounded on current input and dies here.
            self.drop_signal_state();
        }
    }

    pub fn gain_reduction_db(&self) -> f32 {
        self.gain_reduction_db
    }

    pub fn clip(&self) -> bool {
        self.clip_hold_frames > 0
    }
}

/// Detector hysteresis: the gate opens at `threshold_db` and
/// only starts its hold/close sequence below
/// `threshold_db - GATE_HYSTERESIS_DB`, so a signal hovering at
/// the threshold does not chatter.
const GATE_HYSTERESIS_DB: f32 = 3.0;
/// Peak-detector envelope decay time constant (ms): bridges
/// waveform cycles so low tones do not modulate the gate.
const GATE_ENV_MS: f32 = 30.0;

/// Built-in gate insert: stereo-linked peak detector (the louder
/// channel controls both, so the image never shifts), hysteresis
/// plus hold against chatter, attack/release smoothing of the
/// gain in the dB domain, and a closed floor of `range_db`
/// (BUILTIN_MINUS_INF_DB = -inf: exact silence once the release
/// settles at the floor). Gain reduction reporting is the
/// current gate gain in dB (0 open, `range_db` closed), shown
/// through the same builtinGr grDb field as the dynamics
/// built-ins. Zero latency: no lookahead.
pub struct BuiltinGate {
    params: GateParams,
    envelope: f32,
    open: bool,
    hold_frames_remaining: usize,
    gain_db: f32,
    bypassed: bool,
    fade: BypassMix,
    clip_hold_frames: usize,
}

impl BuiltinGate {
    pub fn new(params: GateParams) -> Self {
        let params = params.sanitized();
        Self {
            params,
            envelope: 0.0,
            open: false,
            hold_frames_remaining: 0,
            // Start closed at the range floor; attack opens
            // within milliseconds on real signal.
            gain_db: params.range_db,
            bypassed: false,
            fade: BypassMix::new(),
            clip_hold_frames: 0,
        }
    }

    pub fn set_params(&mut self, params: GateParams) {
        self.params = params.sanitized();
        // Deliberately no clamp of the current gain into the
        // new range: raising the floor of a closed gate
        // (-inf to -6 dB, or -60 to 0) snapped the gain to
        // the new floor in one frame -- measured 0.2506 /
        // 0.4995 steps on a 0.5 sine whose own slope is
        // 0.0065. Left alone, process() moves the gain
        // toward the new target with the user's own attack
        // (floor rising, exactly like the gate opening) or
        // release (floor falling, which already measured
        // 0.0029), and GR reports the gain actually applied
        // throughout. gain_db never exceeds 0 by construction.
    }

    pub fn set_bypassed(&mut self, bypassed: bool) {
        if self.bypassed == bypassed {
            return;
        }
        self.bypassed = bypassed;
        if self.fade.switch(bypassed) {
            self.drop_signal_state();
        }
    }

    fn drop_signal_state(&mut self) {
        self.envelope = 0.0;
        self.open = false;
        self.hold_frames_remaining = 0;
        self.gain_db = self.params.range_db;
        self.clip_hold_frames = 0;
    }

    pub fn reset_signal_state(&mut self) {
        self.drop_signal_state();
        self.fade.snap(self.bypassed);
    }

    pub fn fade_active(&self) -> bool {
        self.fade.active(self.bypassed)
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        self.fade.note_processed(interleaved_stereo.len());
        if self.bypassed && !self.fade_active() {
            return;
        }
        let p = self.params;
        let attack = envelope_coeff(p.attack_ms);
        let release = envelope_coeff(p.release_ms);
        let env_decay = 1.0 - envelope_coeff(GATE_ENV_MS);
        let hold_frames = ((p.hold_ms / 1000.0) * SAMPLE_RATE as f32).round() as usize;
        // Threshold decisions in the linear domain: identical
        // comparisons without log10 per frame.
        let open_level = db_to_gain(p.threshold_db);
        let hold_level = db_to_gain(p.threshold_db - GATE_HYSTERESIS_DB);
        // Exact-silence block while closed and settled at the
        // range floor: only the detector envelope decays. The
        // envelope must already be below the open threshold:
        // a decaying envelope still at/above it would OPEN the
        // gate on the normal path (hold + attack toward 0 dB)
        // even with silent input, so that state is not a
        // shortcut candidate.
        // Fade blocks always run per frame (see compressor).
        if !self.fade_active()
            && !self.open
            && self.gain_db == p.range_db
            && self.envelope < open_level
            && interleaved_stereo.iter().all(|sample| *sample == 0.0)
        {
            let frames = (interleaved_stereo.len() / 2) as i32;
            self.envelope = flush_denormal(self.envelope * env_decay.powi(frames));
            self.clip_hold_frames = self
                .clip_hold_frames
                .saturating_sub(interleaved_stereo.len() / 2);
            return;
        }
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let raw = [frame[0], frame[1]];
            let dry = [sanitize(frame[0]), sanitize(frame[1])];
            // Stereo-linked detector: one envelope, one gain.
            let level = dry[0].abs().max(dry[1].abs());
            self.envelope = level.max(self.envelope * env_decay);
            self.envelope = flush_denormal(self.envelope);
            if !self.open {
                if self.envelope >= open_level {
                    self.open = true;
                    self.hold_frames_remaining = hold_frames;
                }
            } else if self.envelope >= hold_level {
                self.hold_frames_remaining = hold_frames;
            } else if self.hold_frames_remaining > 0 {
                self.hold_frames_remaining -= 1;
            } else {
                self.open = false;
            }
            let target_db = if self.open { 0.0 } else { p.range_db };
            let coeff = if target_db > self.gain_db { attack } else { release };
            self.gain_db += (target_db - self.gain_db) * coeff;
            // Snap to the floor: the -inf sentinel must settle at
            // exactly 0 gain, not asymptote just above -90 dB.
            // Snapping within 0.1 dB of the -90 dB floor (gain
            // already below -89.9 dB) is inaudible; other ranges
            // keep the tight 1e-4 snap.
            let snap_db = if target_db <= BUILTIN_MINUS_INF_DB { 0.1 } else { 1e-4 };
            if (target_db - self.gain_db).abs() < snap_db {
                self.gain_db = target_db;
            }
            let gain = builtin_gain(self.gain_db);
            let out = [dry[0] * gain, dry[1] * gain];
            if out[0].abs() > 1.0 || out[1].abs() > 1.0 {
                self.clip_hold_frames = CLIP_HOLD_FRAMES;
            } else if self.clip_hold_frames > 0 {
                self.clip_hold_frames -= 1;
            }
            // The detector runs on current input through the
            // whole fade, so an unbypassed gate opens (or stays
            // closed) on the signal that is actually there.
            let weight = self.fade.advance(self.bypassed);
            let mixed = mix_bypass_frame(raw, [sanitize(out[0]), sanitize(out[1])], weight);
            frame[0] = mixed[0];
            frame[1] = mixed[1];
        }
        if self.bypassed && !self.fade_active() {
            self.drop_signal_state();
        }
    }

    /// Current gate gain in dB (0 open, range_db closed).
    pub fn gain_reduction_db(&self) -> f32 {
        if self.bypassed {
            0.0
        } else {
            self.gain_db
        }
    }

    pub fn clip(&self) -> bool {
        self.clip_hold_frames > 0
    }
}

/// Built-in gain insert: smoothed plain gain (-inf to +48 dB)
/// followed by the integrated limiter section. Limiter off =
/// transparent gain (clip indication only). Limiter on =
/// zero-latency feedforward sample-peak limiting, stereo-linked.
/// Attack/release are milliseconds (attack min 0.01 ms,
/// release min 1 ms): the shortest attack settles within a
/// few samples; a longer attack lets transients pass above
/// the cap while the gain settles, by user choice. Release
/// is exponential in the dB domain.
/// No true-peak detection (removed 2026-12-15).
pub struct BuiltinGain {
    params: GainParams,
    gain: f32,
    gain_target: f32,
    /// Limiter-stage gain (<= 1).
    limiter_gain: f32,
    /// Enable / disable transition of the limiter section
    /// (wet = limited), the same 10 ms smoothstep as a
    /// manual bypass. Measured before this existed (+12 dB
    /// into a -12 dB cap, 100 Hz sine 0.5 -- 0.0261/sample
    /// after the gain stage -- toggled at a peak): enabling at the 0.01 ms
    /// minimum attack stepped 1.0323 (the attack catches
    /// 88% in one frame) and disabling stepped 1.2488,
    /// because set_params forced the limiter gain to 1.
    /// The applied gain is limiter_gain^weight, so the
    /// transition is linear in dB, settled enabled is the
    /// limiter exactly and settled disabled is exactly 1;
    /// the detector keeps tracking current input while any
    /// weight remains, so a reversal never hands over to a
    /// stale gain. The 10 ms after enabling can sit above
    /// the cap -- it is the signal the user was already
    /// hearing, on its way down, and the Master final
    /// ceiling downstream is untouched. A slow user attack
    /// (10 ms measured 0.0222 even before) stays the
    /// detector's own behaviour once the fade settles.
    limiter_mix: BypassMix,
    bypassed: bool,
    fade: BypassMix,
    clip_hold_frames: usize,
}

impl BuiltinGain {
    pub fn new(params: GainParams) -> Self {
        let params = params.sanitized();
        // Start at the target: a slot inserted at -inf is silent
        // from the first frame, not after a fade.
        let gain = builtin_gain(params.gain_db);
        let mut limiter_mix = BypassMix::new();
        if !params.limiter_enabled {
            // Load-time snap: nothing has sounded yet.
            limiter_mix.switch(true);
        }
        Self {
            params,
            gain,
            gain_target: gain,
            limiter_gain: 1.0,
            limiter_mix,
            bypassed: false,
            fade: BypassMix::new(),
            clip_hold_frames: 0,
        }
    }

    pub fn set_params(&mut self, params: GainParams) {
        let was_enabled = self.params.limiter_enabled;
        self.params = params.sanitized();
        self.gain_target = builtin_gain(self.params.gain_db);
        if self.params.limiter_enabled != was_enabled {
            // Fade, never force the gain: disabling hands the
            // still-tracking detector over to unity, enabling
            // fades in a detector that starts tracking on the
            // next frame. Before any audio this snaps.
            self.limiter_mix.switch(!self.params.limiter_enabled);
        }
    }

    pub fn set_bypassed(&mut self, bypassed: bool) {
        if self.bypassed == bypassed {
            return;
        }
        self.bypassed = bypassed;
        if self.fade.switch(bypassed) {
            self.drop_signal_state();
        }
    }

    fn drop_signal_state(&mut self) {
        self.gain = self.gain_target;
        self.limiter_gain = 1.0;
        // A fresh insert (unbypass / track return) sounds
        // with the current enable state, not a fade nobody
        // heard the first half of.
        self.limiter_mix.snap(!self.params.limiter_enabled);
        self.clip_hold_frames = 0;
    }

    pub fn reset_signal_state(&mut self) {
        self.drop_signal_state();
        self.fade.snap(self.bypassed);
    }

    pub fn fade_active(&self) -> bool {
        self.fade.active(self.bypassed)
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        self.fade.note_processed(interleaved_stereo.len());
        self.limiter_mix.note_processed(interleaved_stereo.len());
        if self.bypassed && !self.fade_active() {
            return;
        }
        let p = self.params;
        let cap = db_to_gain(p.limiter_cap_db());
        let attack_coeff = envelope_coeff_subsample_ms(p.limiter_attack_ms);
        // dB-domain release: multiply by exp(1/frames) per frame.
        let release_frames = p.limiter_release_ms / 1000.0 * SAMPLE_RATE as f32;
        let release_factor = if release_frames <= 0.0 {
            f32::INFINITY
        } else {
            (1.0 / release_frames).min(50.0).exp()
        };
        // Exact-silence block: advance gain smoothing and limiter
        // release analytically. Output stays zero. Fade blocks
        // (bypass or limiter enable) always run per frame, so
        // silence spends a fade instead of stalling it.
        if !self.fade_active()
            && !self.limiter_mix.active(!p.limiter_enabled)
            && interleaved_stereo.iter().all(|sample| *sample == 0.0)
        {
            let frames = (interleaved_stereo.len() / 2) as i32;
            self.gain = self.gain_target
                + (self.gain - self.gain_target) * (1.0 - PARAM_SMOOTH).powi(frames);
            if (self.gain_target - self.gain).abs() < 1e-7 {
                self.gain = self.gain_target;
            }
            if p.limiter_enabled {
                self.limiter_gain =
                    (self.limiter_gain * release_factor.powi(frames)).min(1.0);
            } else {
                self.limiter_gain = 1.0;
            }
            self.clip_hold_frames = self
                .clip_hold_frames
                .saturating_sub(interleaved_stereo.len() / 2);
            return;
        }
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let raw = [frame[0], frame[1]];
            self.gain += (self.gain_target - self.gain) * PARAM_SMOOTH;
            if (self.gain_target - self.gain).abs() < 1e-7 {
                self.gain = self.gain_target;
            }
            let gained = [
                sanitize(frame[0]) * self.gain,
                sanitize(frame[1]) * self.gain,
            ];
            // Clip = pre-limiter sample peak above 0 dBFS,
            // separate from limiting GR.
            let detect_peak = gained[0].abs().max(gained[1].abs());
            if detect_peak > 1.0 {
                self.clip_hold_frames = CLIP_HOLD_FRAMES;
            } else if self.clip_hold_frames > 0 {
                self.clip_hold_frames -= 1;
            }
            let limiter_weight = self.limiter_mix.advance(!p.limiter_enabled);
            if p.limiter_enabled || limiter_weight > 0.0 {
                // The detector also runs through a disable
                // fade: the gain being faded out is the one
                // current input earns, not a frozen one.
                let target = if detect_peak > cap && detect_peak > 0.0 {
                    cap / detect_peak
                } else {
                    1.0
                };
                if target < self.limiter_gain {
                    // Attack smoothing with the 0.01 ms minimum
                    // time constant.
                    self.limiter_gain += (target - self.limiter_gain) * attack_coeff;
                    if (target - self.limiter_gain).abs() < 1e-7 {
                        self.limiter_gain = target;
                    }
                } else {
                    self.limiter_gain = (self.limiter_gain * release_factor).min(target);
                }
            } else {
                self.limiter_gain = 1.0;
            }
            // dB-linear blend; settled weights are exact, and
            // powf only runs inside the 10 ms transition.
            let limiter_gain = if limiter_weight >= 1.0 {
                self.limiter_gain
            } else if limiter_weight <= 0.0 {
                1.0
            } else {
                self.limiter_gain.powf(limiter_weight)
            };
            // During a fade-in the limiter already tracks current
            // input, so the wet side it hands over to is the
            // limited signal, not a transient the limiter has
            // yet to catch; the dry side is what the user was
            // hearing anyway.
            let weight = self.fade.advance(self.bypassed);
            let mixed = mix_bypass_frame(
                raw,
                [
                    sanitize(gained[0] * limiter_gain),
                    sanitize(gained[1] * limiter_gain),
                ],
                weight,
            );
            frame[0] = mixed[0];
            frame[1] = mixed[1];
        }
        if self.bypassed && !self.fade_active() {
            self.drop_signal_state();
        }
    }

    /// Limiter gain reduction in dB (<= 0; 0 when limiter
    /// off): the gain actually applied, so an enable /
    /// disable fade reports its dB-linear share.
    pub fn gain_reduction_db(&self) -> f32 {
        if self.limiter_gain >= 1.0 {
            0.0
        } else {
            20.0 * self.limiter_gain.max(1e-12).log10() * self.limiter_mix.weight()
        }
    }

    pub fn clip(&self) -> bool {
        self.clip_hold_frames > 0
    }
}

/// One loaded built-in insert instance. Created instantly on chain
/// rebuild when the slot is active; dropped when idle/bypassed.
pub enum BuiltinProcessor {
    Eq(BuiltinEq),
    Compressor(BuiltinCompressor),
    Gate(BuiltinGate),
    Gain(BuiltinGain),
}

impl BuiltinProcessor {
    pub fn new(params: BuiltinParams) -> Self {
        match params.sanitized() {
            BuiltinParams::Eq(params) => Self::Eq(BuiltinEq::new(params)),
            BuiltinParams::Compressor(params) => Self::Compressor(BuiltinCompressor::new(params)),
            BuiltinParams::Gate(params) => Self::Gate(BuiltinGate::new(params)),
            BuiltinParams::Gain(params) => Self::Gain(BuiltinGain::new(params)),
        }
    }

    pub fn kind(&self) -> BuiltinKind {
        match self {
            Self::Eq(_) => BuiltinKind::Eq,
            Self::Compressor(_) => BuiltinKind::Compressor,
            Self::Gate(_) => BuiltinKind::Gate,
            Self::Gain(_) => BuiltinKind::Gain,
        }
    }

    /// Update parameters in place (state preserved, changes smoothed).
    /// Returns false when the kind differs; caller then recreates.
    pub fn set_params(&mut self, params: &BuiltinParams) -> bool {
        match (self, params) {
            (Self::Eq(eq), BuiltinParams::Eq(params)) => eq.set_params(*params),
            (Self::Compressor(comp), BuiltinParams::Compressor(params)) => {
                comp.set_params(*params)
            }
            (Self::Gate(gate), BuiltinParams::Gate(params)) => gate.set_params(*params),
            (Self::Gain(gain), BuiltinParams::Gain(params)) => gain.set_params(*params),
            _ => return false,
        }
        true
    }

    /// Built-ins add exactly zero samples of latency by construction.
    pub fn latency_samples(&self) -> u32 {
        0
    }

    pub fn set_bypassed(&mut self, bypassed: bool) {
        // A bypassed built-in must never replay frozen state on
        // unbypass (measured: a 200 Hz low-pass settled on DC
        // 0.5 emitted a 0.4998 tail onto silence after a bypass
        // round trip; a gate stayed open on its frozen envelope,
        // an RMS compressor ducked on its frozen detector).
        // Every kind now fades out on current input over 10 ms
        // and drops its state when the fade settles -- the EQ by
        // blend capture (BuiltinEq::set_bypassed), the dynamics
        // kinds by BypassMix -- and an unbypass fades to a fresh
        // processor with the current settings, never to the
        // pre-bypass signal. Parameters stay throughout.
        match self {
            Self::Eq(eq) => eq.set_bypassed(bypassed),
            Self::Compressor(comp) => comp.set_bypassed(bypassed),
            Self::Gate(gate) => gate.set_bypassed(bypassed),
            Self::Gain(gain) => gain.set_bypassed(bypassed),
        }
    }

    /// Drop every piece of signal state, keeping parameters and
    /// bypass: for a track that stops being processed (additional
    /// input OFF / unassigned while a call keeps its chain
    /// loaded), whose frozen filter tails and envelopes would
    /// otherwise replay minutes-old audio on return. Any bypass
    /// fade snaps with it, so a returning track sounds exactly
    /// its visible chain from the first frame.
    pub fn reset_signal_state(&mut self) {
        match self {
            Self::Eq(eq) => eq.reset_signal_state(),
            Self::Compressor(comp) => comp.reset_signal_state(),
            Self::Gate(gate) => gate.reset_signal_state(),
            Self::Gain(gain) => gain.reset_signal_state(),
        }
    }

    /// A bypassed built-in mid fade-out still has frames to
    /// sound; the chain runner keeps processing it (and meters
    /// the real faded output) until this clears.
    pub fn bypass_fade_active(&self) -> bool {
        match self {
            Self::Eq(eq) => eq.bypassed && eq.fade_active(),
            Self::Compressor(comp) => comp.bypassed && comp.fade_active(),
            Self::Gate(gate) => gate.bypassed && gate.fade_active(),
            Self::Gain(gain) => gain.bypassed && gain.fade_active(),
        }
    }

    #[cfg(test)]
    pub fn is_bypassed(&self) -> bool {
        match self {
            Self::Eq(eq) => eq.bypassed,
            Self::Compressor(comp) => comp.bypassed,
            Self::Gate(gate) => gate.bypassed,
            Self::Gain(gain) => gain.bypassed,
        }
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        match self {
            Self::Eq(eq) => eq.process(interleaved_stereo),
            Self::Compressor(comp) => comp.process(interleaved_stereo),
            Self::Gate(gate) => gate.process(interleaved_stereo),
            Self::Gain(gain) => gain.process(interleaved_stereo),
        }
    }

    /// Current gain reduction in dB (<= 0; EQ always 0, gain
    /// reports its limiter section).
    pub fn gain_reduction_db(&self) -> f32 {
        match self {
            Self::Eq(eq) => eq.gain_reduction_db(),
            Self::Compressor(comp) => comp.gain_reduction_db(),
            Self::Gate(gate) => gate.gain_reduction_db(),
            Self::Gain(gain) => gain.gain_reduction_db(),
        }
    }

    pub fn clip(&self) -> bool {
        match self {
            Self::Eq(eq) => eq.clip(),
            Self::Compressor(comp) => comp.clip(),
            Self::Gate(gate) => gate.clip(),
            Self::Gain(gain) => gain.clip(),
        }
    }

    /// Gate open state for the editor lamp; None for other kinds
    /// (never fabricated for the other kinds).
    pub fn gate_open(&self) -> Option<bool> {
        match self {
            Self::Gate(gate) => Some(gate.open && !gate.bypassed),
            _ => None,
        }
    }
}

pub fn sanitize(sample: f32) -> f32 {
    if sample.is_finite() {
        // Flush denormals; hard clamp at chain boundaries.
        if sample.abs() < 1e-20 {
            0.0
        } else {
            sample.clamp(-1.5, 1.5)
        }
    } else {
        0.0
    }
}

pub fn db_to_gain(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// Fader gain: -60 dB is the bottom of fader travel and is
/// displayed as -inf, so it must be exact silence (a plain
/// db_to_gain(-60) still leaks at -60 dB). Route/send gains
/// already treat -60 as silent in the graph; strip, bus and
/// master faders share the same convention.
pub fn fader_gain_db(db: f32) -> f32 {
    if db <= -60.0 {
        0.0
    } else {
        db_to_gain(db)
    }
}

/// Pan depth (centre attenuation) is fixed at -3 dB; it is not a
/// setting and no profile field carries it. Identical constant in
/// Mixer.ts (PAN_DEPTH_DB).
pub const PAN_DEPTH_DB: f32 = -3.0;

/// Pan law at the fixed -3 dB depth, identical to Mixer.ts
/// panGains: centre attenuated 3 dB on both sides, hard sides
/// unity/silence, favoured side never boosted.
pub fn pan_gains(pan: f32) -> (f32, f32) {
    pan_gains_depth(pan, PAN_DEPTH_DB)
}

/// Pan law with an explicit depth. Only the fixed PAN_DEPTH_DB and
/// the internal 0 dB balance trim use this; depth is never
/// user-selectable.
fn pan_gains_depth(pan: f32, depth_db: f32) -> (f32, f32) {
    let pan = if pan.is_finite() { pan.clamp(-1.0, 1.0) } else { 0.0 };
    if !(depth_db < 0.0) {
        return (
            if pan <= 0.0 { 1.0 } else { 1.0 - pan },
            if pan >= 0.0 { 1.0 } else { 1.0 + pan },
        );
    }
    if pan <= -1.0 { return (1.0, 0.0); }
    if pan >= 1.0 { return (0.0, 1.0); }
    // The only negative depth ever used is the fixed -3 dB law;
    // its centre/k are constants (bit-identical to evaluating
    // 10^(-3/20) and ln(centre)/ln(1/sqrt2) at runtime:
    // centre bits 0x3f353bef, k bits 0x3f7f1fc3), so plan-rate
    // pan construction skips a powf and two ln calls per knob.
    let k = if depth_db == PAN_DEPTH_DB {
        0.9965784
    } else {
        let centre = 10f32.powf(depth_db.clamp(-6.0, 0.0) / 20.0);
        centre.ln() / std::f32::consts::FRAC_1_SQRT_2.ln()
    };
    let t = (pan + 1.0) / 2.0;
    // Clamp: cos(pi/2) is a tiny negative in float, and powf of a
    // negative base with fractional exponent is NaN (hard-right pan).
    (
        (t * std::f32::consts::FRAC_PI_2).cos().max(0.0).powf(k),
        (t * std::f32::consts::FRAC_PI_2).sin().max(0.0).powf(k),
    )
}

/// Dual-pan matrix: outL = inL*ll + inR*rl, outR = inL*lr + inR*rr.
/// Pro Tools stereo track: L/R channels each have a mono pan knob
/// (defaults L100/R100), fixed -3 dB pan law per knob, legacy
/// single-pan balance trim applied after. Migrated old profiles
/// (defaults + legacy pan) sound identical; resetting both knobs
/// returns to that sound. Identical to Mixer.ts dualPanMatrix.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PanMatrix {
    pub ll: f32,
    pub lr: f32,
    pub rl: f32,
    pub rr: f32,
}

impl PanMatrix {
    #[cfg(test)]
    pub const IDENTITY: Self = Self { ll: 1.0, lr: 0.0, rl: 0.0, rr: 1.0 };
    pub fn apply(&self, in_l: f32, in_r: f32) -> (f32, f32) {
        (in_l * self.ll + in_r * self.rl, in_l * self.lr + in_r * self.rr)
    }
}

pub fn dual_pan_matrix(pan_left: f32, pan_right: f32, balance_pan: f32) -> PanMatrix {
    let l = pan_gains(pan_left);
    let r = pan_gains(pan_right);
    // Balance trim uses the 0 dB law; profile migration folds any
    // legacy pan-depth attenuation into the trim + gain.
    let bal = pan_gains_depth(balance_pan, 0.0);
    PanMatrix { ll: l.0 * bal.0, lr: l.1 * bal.1, rl: r.0 * bal.0, rr: r.1 * bal.1 }
}

/// Balance as a diagonal matrix (mono strips, send pan), fixed
/// -3 dB pan depth.
pub fn balance_matrix(pan: f32) -> PanMatrix {
    let bal = pan_gains(pan);
    PanMatrix { ll: bal.0, lr: 0.0, rl: 0.0, rr: bal.1 }
}

/// Fixed-track pan: centre is unity (0 dB law). Entry
/// centre-monoize already sums L+R, so stacking the -3 dB
/// centre attenuation would put a one-sided input -3 dB under
/// its input peak at Master; the ruling baseline is equal
/// level, equal L/R, at centre.
pub fn fixed_pan_matrix(pan: f32) -> PanMatrix {
    let bal = pan_gains_depth(pan, 0.0);
    PanMatrix { ll: bal.0, lr: 0.0, rl: 0.0, rr: bal.1 }
}

/// Peak magnitude to dB for meters/diagnostics. The result is
/// always finite: an infinite sample (a faulted plug-in can
/// leave one in a block before sanitizing) previously produced
/// +inf dB, which serde_json serializes as null in meter
/// events. NaN samples are ignored (matching block_peak); an
/// infinite or absurd peak caps at +120 dB, far past any meter.
fn peak_magnitude_db(peak: f32) -> f32 {
    if peak > 0.0 {
        (20.0 * peak.min(1e6).log10()).min(120.0)
    } else {
        -120.0
    }
}

fn finite_peak(acc: f32, sample: f32) -> f32 {
    if sample.is_nan() {
        acc
    } else {
        acc.max(sample.abs())
    }
}

/// Peak dB of one channel (0=L, 1=R) of interleaved stereo, no alloc.
/// Meter tap helper: source meters read the raw input tap, bus meters
/// read the summed bus; neither approximates from the other.
pub fn peak_db_channel(interleaved: &[f32], channel: usize) -> f32 {
    let peak = interleaved
        .iter()
        .skip(channel)
        .step_by(2)
        .fold(0.0f32, |acc, s| finite_peak(acc, *s));
    peak_magnitude_db(peak)
}

/// True when any sample reaches/exceeds 0 dBFS (clip indication).
pub fn clipped(interleaved: &[f32]) -> bool {
    interleaved.iter().any(|s| s.abs() >= 1.0)
}

/// Master final ceiling, -1 dBFS sample peak. This is NOT a
/// true-peak limiter (TP was removed by spec and must not be
/// reintroduced under another name): it bounds the sample
/// peak of the summed Master OUT after the mute/PTT gate, so
/// a +6 dB centre-mono sum or stacked strips can never hand
/// the Opus encoder an over-ceiling sample. Below the knee
/// the signal is bit-transparent; above it a tanh soft knee
/// approaches the ceiling asymptotically, so the output peak
/// is always <= ceiling with no hard-clip corner. Gain
/// staging remains the user's faders/preamps; this is a
/// safety ceiling, not a master insert/fader (Master stays
/// meter-only).
pub const MASTER_FINAL_CEILING_DB: f32 = -1.0;
const _: () = assert!(MASTER_FINAL_CEILING_DB == -1.0);
/// Soft-knee start (linear below): -2.5 dBFS.
pub const MASTER_FINAL_CEILING_KNEE: f32 = 0.75;

pub fn master_final_ceiling() -> f32 {
    // 10^(-1/20), bit-identical to db_to_gain(-1.0)
    // (bits 0x3f642905); called per audio block, so no powf.
    0.8912509
}

/// Apply the Master final ceiling in place. Returns the
/// pre-ceiling peak (for clip indication: ceiling engaged
/// when it exceeds the ceiling) — meters read the
/// post-ceiling signal that is actually sent.
pub fn apply_master_final_ceiling(block: &mut [f32]) -> f32 {
    let ceiling = master_final_ceiling();
    let knee = MASTER_FINAL_CEILING_KNEE.min(ceiling);
    let span = ceiling - knee;
    let mut pre_peak = 0.0f32;
    for sample in block.iter_mut() {
        // Not sanitize(): its +-1.5 chain-boundary clamp would
        // hide the true summed peak from clip reporting and
        // pre-shape the knee. Non-finite still becomes silence.
        let value = if sample.is_finite() && sample.abs() >= 1e-20 {
            *sample
        } else {
            0.0
        };
        pre_peak = pre_peak.max(value.abs());
        let magnitude = value.abs();
        *sample = if magnitude <= knee {
            value
        } else {
            // tanh asymptote: output < ceiling for any finite
            // input, derivative 1 at the knee (no corner).
            let shaped = knee + span * ((magnitude - knee) / span).tanh();
            if value < 0.0 { -shaped } else { shaped }
        };
    }
    pre_peak
}

/// Direct-share (bus 2) final ceiling (04 ruling): same
/// -1 dBFS sample-peak tanh soft knee as Master (Master
/// behaviour itself unchanged), replacing the +-1.0 hard
/// clamp that handed the encoder 0 dBFS corners. Returns
/// (pre-ceiling peak, samples over the ceiling) so the
/// caller counts engagement; below the knee transparent.
pub fn apply_share_final_ceiling(block: &mut [f32]) -> (f32, u64) {
    let ceiling = master_final_ceiling();
    let over = block
        .iter()
        .filter(|s| s.is_finite() && s.abs() > ceiling)
        .count() as u64;
    (apply_master_final_ceiling(block), over)
}

/// Sum `src` into `dst` and bound the result with the Master
/// final ceiling (Discord bus 252: gated Master OUT + direct
/// share). The sum must NOT pass through sanitize() first:
/// its +-1.5 chain-boundary clamp hard-flattens every hotter
/// sample to one value before the soft knee sees it (measured
/// 2026-12-17 Linux field test round 14: raw sum peak 1.861,
/// 100,018 of 676,800 samples clamped to the same plateau),
/// which is exactly the hard-clip corner
/// apply_master_final_ceiling documents avoiding. The ceiling
/// itself silences non-finite/denormal samples, so no
/// pre-sanitizing is needed for safety either.
pub fn sum_and_apply_master_final_ceiling(dst: &mut [f32], src: &[f32]) -> f32 {
    for (dst, src) in dst.iter_mut().zip(src.iter()) {
        *dst += *src;
    }
    apply_master_final_ceiling(dst)
}

/// Dynamic loop-gain guard for a feedback (self-capture) path
/// whose insert chain contains an external VST3 plug-in. The
/// static -12 dB cap (config::effective_route_gains) covers every
/// engine-known stage, but a plug-in's internal gain is not in
/// the profile, so a +24 dB makeup inside the plug-in would
/// defeat the cap and howl. This guard bounds the chain's
/// measured gain instead, on BOTH peak and RMS: the chain output
/// peak/RMS may not exceed the chain input peak/RMS envelope
/// times the allowance (the headroom the static loop total
/// leaves below the cap). Peak-only bounding missed broadband
/// RMS boost (heavy compression raising RMS at the same peak,
/// which raises the recirculating level just as surely); the RMS
/// ceiling closes that. Gain reduction is instant within the
/// block (the block peak/RMS are measured before scaling, so no
/// sample overshoots) and release is smoothed upward only, which
/// can only attenuate more than the bound requires. The input
/// envelopes decay slowly (-60 dB / 2 s) so delay/reverb tails
/// are not chopped the moment the input stops, while a
/// recirculating signal still decays: every loop trip passes the
/// static -12 dB, and the envelopes only ever refresh from that
/// attenuated return. A plug-in generating output from silence
/// (self-oscillation) has a zero envelope and is silenced.
///
/// Bus chains sum a non-loop contribution (the fixed send) with
/// the loop contribution (the additional input) before the
/// chain, so measuring the summed input would let a loud fixed
/// signal inflate the envelope and hide external boost of the
/// loop component under it. `process_with_other` therefore takes
/// the two contributions separately: the output ceiling is
/// other_envelope * other_allowance + loop_envelope *
/// loop_allowance (peak and RMS alike), which bounds the loop
/// component's gain even while the fixed send is loud. The cost,
/// only in this self-capture-via-Bus-with-external-slot
/// configuration, is that external boost of the fixed send
/// through the Bus chain is also held to the built-in allowance:
/// a nonlinear chain's output cannot be separated back into
/// contributions, and the -12 dB loop guarantee wins over that
/// boost (the assignment and saved gains are untouched).
/// Frequency-selective boost that stays under both the peak and
/// RMS ceilings of the summed signal is not separately bounded;
/// it can only grow the loop until it reaches those ceilings,
/// where the static -12 dB return keeps it decaying.
#[derive(Clone, Copy, Debug)]
pub struct LoopGainGuard {
    loop_peak_envelope: f32,
    loop_rms_envelope: f32,
    other_peak_envelope: f32,
    other_rms_envelope: f32,
    gain: f32,
}

/// Envelope decay per 5 ms block: -60 dB over 2 s (400 blocks).
const LOOP_GUARD_ENVELOPE_DECAY: f32 = 0.982_8;
/// Release smoothing per block toward a higher target gain.
const LOOP_GUARD_RELEASE: f32 = 0.1;

impl Default for LoopGainGuard {
    fn default() -> Self {
        Self {
            loop_peak_envelope: 0.0,
            loop_rms_envelope: 0.0,
            other_peak_envelope: 0.0,
            other_rms_envelope: 0.0,
            gain: 1.0,
        }
    }
}

fn finite_abs(value: f32) -> f32 {
    if value.is_finite() { value.abs() } else { 0.0 }
}

impl LoopGainGuard {
    /// Bound `block` (chain output, interleaved stereo) so its
    /// peak and RMS stay within the loop input envelopes times
    /// `10^(allowance_db/20)`. Returns the gain applied
    /// (1.0 = untouched).
    pub fn process(
        &mut self,
        input_peak: f32,
        input_rms: f32,
        allowance_db: f32,
        block: &mut [f32],
    ) -> f32 {
        self.process_with_other(0.0, 0.0, 0.0, input_peak, input_rms, allowance_db, block)
    }

    /// Like `process`, for a chain whose input sums a non-loop
    /// contribution (`other_*`, allowed `other_allowance_db` of
    /// measured gain: the built-in bound the static cap already
    /// paid for) with the loop contribution (`loop_*`, allowed
    /// `loop_allowance_db`). Ceilings are the sum of the two
    /// contribution ceilings, never the summed-input envelope.
    #[allow(clippy::too_many_arguments)]
    pub fn process_with_other(
        &mut self,
        other_peak: f32,
        other_rms: f32,
        other_allowance_db: f32,
        loop_peak: f32,
        loop_rms: f32,
        loop_allowance_db: f32,
        block: &mut [f32],
    ) -> f32 {
        self.loop_peak_envelope =
            finite_abs(loop_peak).max(self.loop_peak_envelope * LOOP_GUARD_ENVELOPE_DECAY);
        self.loop_rms_envelope =
            finite_abs(loop_rms).max(self.loop_rms_envelope * LOOP_GUARD_ENVELOPE_DECAY);
        self.other_peak_envelope =
            finite_abs(other_peak).max(self.other_peak_envelope * LOOP_GUARD_ENVELOPE_DECAY);
        self.other_rms_envelope =
            finite_abs(other_rms).max(self.other_rms_envelope * LOOP_GUARD_ENVELOPE_DECAY);
        // A NEGATIVE allowance is real and must bind: a chain
        // whose built-ins book -24 dB (iLIMIT gain / EQ trim)
        // leaves 12 dB of external headroom under the -12 dB
        // loop cap, so its measured chain allowance is -12 dB.
        // Clamping that to 0 dB let an external +24 dB makeup
        // bring the chain to unity and the loop to 0 dB -- the
        // howl the guard exists to prevent. Only the absurd
        // ends clamp (stacked built-in bounds can book hundreds
        // of dB; db_to_gain must stay finite).
        let allowance_gain = |db: f32| {
            if db.is_finite() {
                db_to_gain(db.clamp(-200.0, 200.0))
            } else if db > 0.0 {
                db_to_gain(200.0)
            } else {
                0.0
            }
        };
        let peak_ceiling = self.other_peak_envelope * allowance_gain(other_allowance_db)
            + self.loop_peak_envelope * allowance_gain(loop_allowance_db);
        let rms_ceiling = self.other_rms_envelope * allowance_gain(other_allowance_db)
            + self.loop_rms_envelope * allowance_gain(loop_allowance_db);
        let out_peak = block_peak(block);
        let out_rms = block_rms(block);
        let mut target = 1.0f32;
        if out_peak > peak_ceiling && out_peak > 0.0 {
            target = target.min(peak_ceiling / out_peak);
        }
        if out_rms > rms_ceiling && out_rms > 0.0 {
            target = target.min(rms_ceiling / out_rms);
        }
        if target < self.gain {
            self.gain = target;
        } else {
            self.gain += (target - self.gain) * LOOP_GUARD_RELEASE;
        }
        if self.gain < 1.0 {
            for sample in block.iter_mut() {
                *sample = sanitize(*sample * self.gain);
            }
        }
        self.gain
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// Peak absolute sample of an interleaved block (finite only).
pub fn block_peak(interleaved: &[f32]) -> f32 {
    interleaved
        .iter()
        .fold(0.0f32, |acc, s| acc.max(if s.is_finite() { s.abs() } else { 0.0 }))
}

/// RMS of an interleaved block (finite samples only; non-finite
/// samples count as silence, matching block_peak).
pub fn block_rms(interleaved: &[f32]) -> f32 {
    if interleaved.is_empty() {
        return 0.0;
    }
    // Accumulate in f64: in f32 a finite-but-huge sample
    // (1e20, reachable from a faulted plug-in block) squared
    // to inf, and the loop-gain guard's RMS ceiling/target
    // arithmetic then degenerated (inf envelope = no bound).
    let sum: f64 = interleaved
        .iter()
        .map(|s| {
            if s.is_finite() {
                let value = *s as f64;
                value * value
            } else {
                0.0
            }
        })
        .sum();
    (sum / interleaved.len() as f64).sqrt() as f32
}

#[derive(Clone, Copy, Debug)]
pub struct Strip {
    pub gain_db: f32,
    /// Mono pan / stereo balance trim (see dual_pan_matrix).
    pub pan: f32,
    /// Dual pan knobs; Some only for stereo strips/buses.
    pub pan_left: Option<f32>,
    pub pan_right: Option<f32>,
    pub muted: bool,
    /// Track off/inactive: silent incl. sends, distinct from mute.
    pub inactive: bool,
    pub solo: bool,
    /// Solo Safe: stays audible while other strips are soloed.
    pub solo_safe: bool,
    /// Built-in input preamp: linear gain in percent (0-398,
    /// +12.0 dB max, unity 100). Applied at the input, before
    /// inserts; always present, independent of the VST3 chain.
    /// There is no output preamp.
    pub preamp_percent: f32,
}

impl Default for Strip {
    fn default() -> Self {
        Self {
            gain_db: 0.0,
            pan: 0.0,
            pan_left: None,
            pan_right: None,
            muted: false,
            inactive: false,
            solo: false,
            solo_safe: false,
            preamp_percent: 100.0,
        }
    }
}

impl Strip {
    /// Dual matrix when both knobs present, else balance.
    pub fn pan_matrix(&self) -> PanMatrix {
        match (self.pan_left, self.pan_right) {
            (Some(l), Some(r)) => dual_pan_matrix(l, r, self.pan),
            _ => balance_matrix(self.pan),
        }
    }
}

/// Apply the built-in input preamp gain (percent/100) in place.
/// Signal order: input -> input preamp -> insert chain ->
/// mute/fader -> output -> master. No output preamp exists.
pub fn apply_preamp(block: &mut [f32], preamp_percent: f32) {
    let percent = if preamp_percent.is_finite() { preamp_percent.clamp(0.0, 398.0) } else { 100.0 };
    if (percent - 100.0).abs() < f32::EPSILON {
        return;
    }
    let gain = percent / 100.0;
    for sample in block.iter_mut() {
        *sample = sanitize(*sample * gain);
    }
}

/// Apply strip gain/pan/mute/solo into `out` (additive mix).
pub fn mix_strip(strip: &Strip, any_solo: bool, input: &[f32], out: &mut [f32]) {
    if strip.inactive || strip.muted || (any_solo && !strip.solo && !strip.solo_safe) {
        return;
    }
    let gain = fader_gain_db(strip.gain_db);
    let matrix = strip.pan_matrix();
    for (i, frame) in input.chunks_exact(2).enumerate() {
        if i * 2 + 1 >= out.len() {
            break;
        }
        let (l, r) = matrix.apply(sanitize(frame[0]), sanitize(frame[1]));
        out[i * 2] += l * gain;
        out[i * 2 + 1] += r * gain;
    }
}

pub fn peak_db(interleaved: &[f32]) -> f32 {
    let peak = interleaved
        .iter()
        .fold(0.0f32, |acc, s| finite_peak(acc, *s));
    peak_magnitude_db(peak)
}

/// Windowed-sinc resampler to 48 kHz stereo. Stateful across
/// blocks; a device format change recreates the capture (and this
/// resampler) at the new rate instead of mutating it mid-stream.
pub struct Resampler {
    input_rate: u32,
    history: Vec<[f32; 2]>, // recent input frames
    phase: f64,             // fractional read position within history stream
    consumed: u64,          // total input frames appended
    emitted_base: u64,      // input-frame index of history[0]
    /// Clock-drift correction in ppm: positive consumes input faster
    /// (capture clock running fast relative to the 48 kHz tick).
    drift_ppm: f64,
    /// Cached sinc kernel constants for the current cutoff
    /// (rebuilt only when the input rate changes the cutoff).
    kernel: Option<SincKernel>,
}

/// Clock-drift correction for one capture ring.
///
/// The capture device clock and the engine 48 kHz tick are independent
/// crystals; even 50 ppm of drift fills or drains a ring by ~2.4
/// frames/s, which without correction becomes a periodic drop-oldest
/// or zero-fill click. This controller observes ring fill against a
/// target and produces a smoothed resampler ratio correction
/// (clamped to +-2000 ppm, far above real crystal drift but below
/// audible pitch shift). It stays at zero until the ring first
/// reaches the target (priming), so startup fill is not mistaken
/// for a slow clock.
pub struct DriftController {
    target_frames: usize,
    primed: bool,
    correction_ppm: f64,
}

impl DriftController {
    pub fn new(target_frames: usize) -> Self {
        Self { target_frames: target_frames.max(1), primed: false, correction_ppm: 0.0 }
    }

    /// Feed the current ring fill; returns the correction to apply
    /// to the resampler ratio.
    pub fn update(&mut self, fill_frames: usize) -> f64 {
        if !self.primed {
            if fill_frames >= self.target_frames {
                self.primed = true;
            } else {
                return 0.0;
            }
        }
        let error = (fill_frames as f64 - self.target_frames as f64) / self.target_frames as f64;
        // Deadband: +-2% of target is normal packet jitter.
        let target_ppm = if error.abs() < 0.02 {
            0.0
        } else {
            (error * 5000.0).clamp(-2000.0, 2000.0)
        };
        // Smooth so the ratio never steps audibly (tau ~50 updates).
        self.correction_ppm += (target_ppm - self.correction_ppm) * 0.02;
        self.correction_ppm
    }
}

const SINC_RADIUS: usize = 16;
const SINC_TAPS: usize = 2 * SINC_RADIUS + 1;

/// Per-tap constants for the windowed-sinc kernel at one cutoff.
/// The kernel weight for tap `k` at fractional phase `frac` is
/// `window[k] * sin(pi*cutoff*(frac-k)) / (pi*(frac-k))`. The
/// window depends only on `k`, and
/// `sin(pi*cutoff*frac - pi*cutoff*k)` expands by angle addition
/// into per-frame `sin/cos(pi*cutoff*frac)` times per-tap
/// `sin/cos(pi*cutoff*k)` constants. Precomputing those turns
/// 99 transcendentals per output frame (sin + 2 cos per tap)
/// into 2, with identical math; measured on the Linux field
/// test, the direct form burned ~11% of a core per capture
/// stream whenever drift correction left the fast path.
struct SincKernel {
    cutoff: f64,
    window: [f64; SINC_TAPS],
    sin_b: [f64; SINC_TAPS],
    cos_b: [f64; SINC_TAPS],
}

impl SincKernel {
    fn new(cutoff: f64) -> Self {
        let mut kernel = Self {
            cutoff,
            window: [0.0; SINC_TAPS],
            sin_b: [0.0; SINC_TAPS],
            cos_b: [0.0; SINC_TAPS],
        };
        for (i, k) in (-(SINC_RADIUS as i64)..=(SINC_RADIUS as i64)).enumerate() {
            // Blackman window.
            let t = (k as f64 / SINC_RADIUS as f64 + 1.0) / 2.0;
            kernel.window[i] = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * t).cos()
                + 0.08 * (4.0 * std::f64::consts::PI * t).cos();
            let b = std::f64::consts::PI * cutoff * k as f64;
            kernel.sin_b[i] = b.sin();
            kernel.cos_b[i] = b.cos();
        }
        kernel
    }

    /// Kernel weights for one output frame at fractional phase
    /// `frac` in [0, 1). Tap `i` multiplies history frame
    /// `base + i - SINC_RADIUS`.
    fn weights(&self, frac: f64) -> [f64; SINC_TAPS] {
        let a = std::f64::consts::PI * self.cutoff * frac;
        let (sin_a, cos_a) = a.sin_cos();
        let mut weights = [0.0f64; SINC_TAPS];
        for (i, k) in (-(SINC_RADIUS as i64)..=(SINC_RADIUS as i64)).enumerate() {
            let x = frac - k as f64;
            let sinc = if x.abs() < 1e-9 {
                self.cutoff
            } else {
                (sin_a * self.cos_b[i] - cos_a * self.sin_b[i]) / (std::f64::consts::PI * x)
            };
            weights[i] = sinc * self.window[i];
        }
        weights
    }
}

/// Sane capture-rate window. A driver reporting 0/1 Hz (the old
/// `max(1)`) made one ordinary packet expand into tens of
/// millions of output frames in the sinc loop -- a wedged
/// capture thread, not audio. Real endpoints (8 kHz Bluetooth
/// to 384 kHz interfaces) sit well inside this.
fn sane_input_rate(input_rate: u32) -> u32 {
    input_rate.clamp(4_000, 768_000)
}

impl Resampler {
    pub fn new(input_rate: u32) -> Self {
        Self {
            input_rate: sane_input_rate(input_rate),
            history: Vec::with_capacity(8192),
            phase: 0.0,
            consumed: 0,
            emitted_base: 0,
            drift_ppm: 0.0,
            kernel: None,
        }
    }

    /// Apply a clock-drift correction (see DriftController). Clamped
    /// so a bogus value can never pitch-shift the stream audibly.
    pub fn set_drift_ppm(&mut self, ppm: f64) {
        self.drift_ppm = if ppm.is_finite() { ppm.clamp(-2000.0, 2000.0) } else { 0.0 };
    }

    #[cfg(test)]
    pub fn drift_ppm(&self) -> f64 {
        self.drift_ppm
    }

    #[cfg(test)]
    pub fn set_input_rate(&mut self, input_rate: u32) {
        // Follow device rate changes without dropping state.
        self.input_rate = sane_input_rate(input_rate);
    }

    /// Append input frames (interleaved, `channels` per frame, channel
    /// pair starting at `pair_start`) and emit resampled 48 kHz stereo
    /// frames into `out` (appended).
    pub fn process(
        &mut self,
        input: &[f32],
        channels: usize,
        pair_start: usize,
        out: &mut Vec<f32>,
    ) {
        if channels == 0 {
            return;
        }
        for frame in input.chunks_exact(channels) {
            let left = frame.get(pair_start).copied().unwrap_or(0.0);
            let right = if channels == 1 {
                left
            } else {
                // saturating: a bogus pair_start at usize::MAX
                // overflowed here (debug panic on the capture
                // thread) instead of reading as silence.
                frame
                    .get(pair_start.saturating_add(1))
                    .copied()
                    .unwrap_or(left)
            };
            self.history.push([sanitize(left), sanitize(right)]);
            self.consumed += 1;
        }
        if self.input_rate == SAMPLE_RATE && self.drift_ppm.abs() < 1.0 {
            // Fast path: still go through history so rate switches
            // are seamless, and hold the SAME SINC_RADIUS+1 frame
            // lookahead tail the sinc path holds, so latency is
            // constant across fast<->sinc transitions. Draining
            // everything (zero latency) made every transition a
            // 17-frame step: fast->sinc withheld 17 frames,
            // sinc->fast released them at once. Against the
            // 240-frame ring target (deadband +-4.8 frames) that
            // step is a 7% fill error, so the DriftController
            // itself drove a ~1 Hz limit cycle after any drift
            // episode even on a perfect clock (simulated closed
            // loop, 480-frame packets: 1205 transitions and a
            // 238<->255 fill sawtooth over 600 s, sinc engaged
            // ~99% of packets so the fast path saved almost no
            // CPU either). With constant latency the same sim
            // settles in 2 transitions, fill 236, correction
            // decaying to zero and staying on the fast path.
            // The cost is 17 frames (0.35 ms) of latency at
            // 48 kHz, paid once at stream start exactly as the
            // sinc path always paid it. Raw output starts at the
            // frame nearest `phase`, the next un-emitted centre
            // (history before it is sinc lookback, already
            // emitted; draining from 0 re-emitted it), and stops
            // SINC_RADIUS+1 frames short of the newest input,
            // mirroring the sinc emission condition below.
            let start = (self.phase.round() as usize).min(self.history.len());
            let end = self.history.len().saturating_sub(SINC_RADIUS + 1);
            if end <= start {
                // Nothing due yet (stream start, or a small
                // packet right after a sinc stretch): keep
                // history and phase for the next packet.
                return;
            }
            for frame in &self.history[start..end] {
                out.push(frame[0]);
                out.push(frame[1]);
            }
            // Drop consumed history, keeping radius lookback
            // before the next un-emitted centre, exactly the
            // state the sinc path maintains.
            let drop = end.saturating_sub(SINC_RADIUS);
            if drop > 0 {
                self.history.drain(..drop);
                self.emitted_base += drop as u64;
            }
            self.phase = (end - drop) as f64;
            return;
        }
        let step = self.input_rate as f64 / SAMPLE_RATE as f64 * (1.0 + self.drift_ppm / 1_000_000.0);
        // Cutoff for downsampling to avoid aliasing.
        let cutoff = (SAMPLE_RATE as f64 / self.input_rate as f64).min(1.0);
        if self.kernel.as_ref().is_none_or(|kernel| kernel.cutoff != cutoff) {
            self.kernel = Some(SincKernel::new(cutoff));
        }
        let kernel = self.kernel.as_ref().expect("kernel just built");
        // Need SINC_RADIUS frames of lookahead.
        while self.phase + SINC_RADIUS as f64 + 1.0 < self.history.len() as f64 {
            let center = self.phase;
            let base = center.floor() as i64;
            let weights = kernel.weights(center - base as f64);
            let mut acc = [0.0f64; 2];
            let mut weight_sum = 0.0f64;
            if base >= SINC_RADIUS as i64 {
                // Steady state: the emission condition above
                // guarantees base+SINC_RADIUS is in history, so
                // the whole tap window is one slice -- no per-tap
                // bounds branch or index arithmetic. Same tap
                // order and operations as the guarded loop, so
                // output is bit-identical; measured ~13% faster
                // on 48 kHz sinc blocks (standalone bench, ratio
                // 0.85-0.88 over 9 trials).
                let base = base as usize;
                for (w, frame) in weights
                    .iter()
                    .zip(&self.history[base - SINC_RADIUS..=base + SINC_RADIUS])
                {
                    acc[0] += frame[0] as f64 * w;
                    acc[1] += frame[1] as f64 * w;
                    weight_sum += w;
                }
            } else {
                // Stream start (phase still inside the first
                // radius): taps before history[0] are skipped
                // and the weight sum renormalizes.
                for (i, k) in (-(SINC_RADIUS as i64)..=(SINC_RADIUS as i64)).enumerate() {
                    let idx = base + k;
                    if idx < 0 || idx as usize >= self.history.len() {
                        continue;
                    }
                    let w = weights[i];
                    let frame = self.history[idx as usize];
                    acc[0] += frame[0] as f64 * w;
                    acc[1] += frame[1] as f64 * w;
                    weight_sum += w;
                }
            }
            if weight_sum.abs() > 1e-9 {
                out.push(sanitize((acc[0] / weight_sum) as f32));
                out.push(sanitize((acc[1] / weight_sum) as f32));
            }
            self.phase += step;
        }
        // Drop consumed history, keeping radius lookback.
        let drop = (self.phase.floor() as usize).saturating_sub(SINC_RADIUS);
        if drop > 0 && drop <= self.history.len() {
            self.history.drain(..drop);
            self.phase -= drop as f64;
            self.emitted_base += drop as u64;
        }
    }
}

/// Silence detector for the ASIO blind-spot warning. Threshold and
/// warn delay are fixed (not profile settings): -70 dB for 3 s.
pub struct SilenceDetector {
    silent_since_ms: Option<u64>,
}

impl SilenceDetector {
    const THRESHOLD_DB: f32 = -70.0;
    const WARN_AFTER_MS: u64 = 3000;

    pub fn new() -> Self {
        Self { silent_since_ms: None }
    }

    /// Returns true when the warning should be shown.
    pub fn observe(&mut self, interleaved: &[f32], now_ms: u64) -> bool {
        if peak_db(interleaved) >= Self::THRESHOLD_DB {
            self.silent_since_ms = None;
            return false;
        }
        let since = *self.silent_since_ms.get_or_insert(now_ms);
        now_ms.saturating_sub(since) >= Self::WARN_AFTER_MS
    }
}

/// Hard ceiling on applied latency compensation (2 s at
/// 48 kHz). One constant for the delay line, the config clamp
/// and the latency report, so a plug-in declaring an absurd
/// latency can never make the report claim more compensation
/// than the delay line actually applies.
pub const MAX_COMPENSATION_FRAMES: usize = 96_000;

/// Weighted taps a delay fade can carry. Retargets arrive at
/// most once per 5 ms block (half a fade), so captured weights
/// decay geometrically and pruning below 5e-4 keeps a slider
/// drag far under this; the cap only bounds the per-frame cost.
const DELAY_FADE_SOURCES: usize = 12;

/// Stereo delay line for latency compensation (mix vs plugin
/// chain), with a 10 ms crossfade between taps whenever the
/// compensation retargets.
///
/// Measured before the fade (100 Hz sine 0.5, own slope
/// 0.0065/sample, retargeted at a peak): the read pointer
/// simply jumped, so 0 -> 240 frames stepped 1.0000 and
/// 240 -> 0 the same, 128 -> 256 stepped 0.4381, even
/// 0 -> 48 (1 ms) 0.0917 -- a click every time a plug-in was
/// inserted, removed, bypassed or reported a new latency, or
/// the user offset moved, plus the skipped or replayed span
/// arriving all at once. A line first created when
/// compensation switched on was worse: 480 frames of silence
/// (0.5000 step down) and then the audio of the creation
/// moment (0.5000 step up); main therefore runs the line from
/// the first block, at delay 0 if need be, so the buffer
/// always holds current audio and there is a real tap to fade
/// from and to.
///
/// The fade is between taps of the one buffer, all of them
/// post-chain audio: it introduces no pre-chain dry, so a
/// faulted chain stays silent in everything written after the
/// fault, and the only older audio that can sound is what the
/// new compensation itself asks for (the instant jump replayed
/// exactly the same span, just with a click at each end).
/// During the 10 ms both alignments sound at partial weight
/// (a brief comb, as with a latent plug-in's bypass fade);
/// the last fade frame is the destination tap untouched, so
/// settled delay is sample-exact and bit-identical to the
/// unfaded line, delay 0 included. Retargeting mid-fade
/// captures the exact blend sounding now, so a change every
/// block stays continuous. Fixed-size taps: no allocation or
/// locking on the audio path, and the settled path is the one
/// read it always was.
pub struct DelayLine {
    buffer: Vec<[f32; 2]>,
    write: usize,
    /// Destination tap: the compensation in force.
    delay_frames: usize,
    /// Weighted taps whose blend was sounding when the current
    /// fade began (first `fade_source_count`; weights sum to 1).
    fade_sources: [(usize, f32); DELAY_FADE_SOURCES],
    fade_source_count: usize,
    fade_progress: f32,
    /// False until the first frame: a line created with
    /// compensation already in force snaps, so a returning
    /// source starts from a fresh silent line at the right
    /// delay instead of fading in audio nobody heard.
    processed_any: bool,
}

impl DelayLine {
    pub fn new(max_delay_frames: usize) -> Self {
        Self {
            // +1: the write slot itself, so max_delay_frames is
            // actually reachable (set_delay caps at len - 1).
            buffer: vec![[0.0, 0.0]; max_delay_frames.max(1) + 1],
            write: 0,
            delay_frames: 0,
            fade_sources: [(0, 0.0); DELAY_FADE_SOURCES],
            fade_source_count: 0,
            fade_progress: 1.0,
            processed_any: false,
        }
    }

    pub fn set_delay_frames(&mut self, frames: usize) {
        let frames = frames.min(self.buffer.len() - 1);
        if frames == self.delay_frames {
            // The steady state: main retargets every block.
            return;
        }
        if !self.processed_any {
            self.delay_frames = frames;
            return;
        }
        // Capture the exact blend sounding now: settled, the
        // old tap alone; mid-fade, the sources at their current
        // share plus the old destination at its own. Same-delay
        // taps merge, inaudible weights (<= 5e-4, a <= 0.0015
        // step even between full-scale opposite taps) prune,
        // and the cap drops the smallest, as the EQ fade does.
        let mut taps = [(0usize, 0.0f32); DELAY_FADE_SOURCES + 1];
        let mut count = 0usize;
        let mut add = |delay: usize, weight: f32| {
            if let Some(tap) = taps[..count].iter_mut().find(|tap| tap.0 == delay) {
                tap.1 += weight;
            } else {
                taps[count] = (delay, weight);
                count += 1;
            }
        };
        if self.fade_source_count == 0 {
            add(self.delay_frames, 1.0);
        } else {
            let weight = smoothstep(self.fade_progress);
            for (delay, source_weight) in self.fade_sources[..self.fade_source_count].iter() {
                add(*delay, *source_weight * (1.0 - weight));
            }
            add(self.delay_frames, weight);
        }
        let mut kept = 0usize;
        for index in 0..count {
            if taps[index].1 > 5e-4 {
                taps[kept] = taps[index];
                kept += 1;
            }
        }
        count = kept;
        while count > DELAY_FADE_SOURCES {
            let smallest = taps[..count]
                .iter()
                .enumerate()
                .min_by(|(_, a), (_, b)| a.1.total_cmp(&b.1))
                .map(|(index, _)| index)
                .unwrap_or(0);
            taps.copy_within(smallest + 1..count, smallest);
            count -= 1;
        }
        let total: f32 = taps[..count].iter().map(|tap| tap.1).sum();
        if total > 0.0 {
            for tap in taps[..count].iter_mut() {
                tap.1 /= total;
            }
        }
        self.fade_sources[..count].copy_from_slice(&taps[..count]);
        self.fade_source_count = count;
        self.fade_progress = 0.0;
        self.delay_frames = frames;
    }

    fn tap(&self, delay_frames: usize) -> [f32; 2] {
        let capacity = self.buffer.len();
        self.buffer[(self.write + capacity - delay_frames) % capacity]
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        if interleaved_stereo.len() >= 2 {
            self.processed_any = true;
        }
        let capacity = self.buffer.len();
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            self.buffer[self.write] = [frame[0], frame[1]];
            let destination = self.tap(self.delay_frames);
            let out = if self.fade_source_count == 0 {
                destination
            } else {
                // Time-based: silent blocks spend the fade too.
                self.fade_progress =
                    (self.fade_progress + 1.0 / SWITCH_FADE_FRAMES).min(1.0);
                if self.fade_progress >= 1.0 {
                    self.fade_source_count = 0;
                    destination
                } else {
                    let weight = smoothstep(self.fade_progress);
                    let mut faded = [0.0f32; 2];
                    for (delay, source_weight) in
                        self.fade_sources[..self.fade_source_count].iter()
                    {
                        // Finite-guarded only inside the blend:
                        // settled taps stay bit-identical, a
                        // non-finite sample never spreads.
                        let tap = finite_frame(self.tap(*delay));
                        faded[0] += tap[0] * *source_weight;
                        faded[1] += tap[1] * *source_weight;
                    }
                    let destination = finite_frame(destination);
                    [
                        faded[0] * (1.0 - weight) + destination[0] * weight,
                        faded[1] * (1.0 - weight) + destination[1] * weight,
                    ]
                }
            };
            frame[0] = out[0];
            frame[1] = out[1];
            self.write = (self.write + 1) % capacity;
        }
    }
}

/// PCM frame framing on stdout: 'FXP2' | bus u8 | channels u8 |
/// frames u16 LE | seq u32 LE | proof-episode u32 LE | f32 LE
/// samples. The episode stamps which separation-proof verdict
/// episode generated the frame: stdout PCM and stderr reports
/// travel on separate pipes with no cross-stream ordering, so
/// a bus-2/252 frame generated under a since-blocked (or
/// since-replaced) Proven verdict could otherwise reach main
/// after the flip and be forwarded on the new verdict's word.
/// Main forwards share-containing frames only when the stamp
/// equals the current fresh Proven episode.
pub fn encode_pcm_frame(
    bus: u8,
    channels: u8,
    seq: u32,
    proof_episode: u32,
    samples: &[f32],
    out: &mut Vec<u8>,
) {
    // The header is the only length the reader has, so the body
    // must match it exactly whatever the caller hands over:
    // whole frames only (a trailing partial frame would be read
    // as the next frame's magic), capped at the u16 frame count
    // (an over-long block truncated by `as u16` would desync the
    // stream the same way), and channels=0 writes a well-formed
    // empty frame instead of a header plus orphan samples.
    // Current callers always pass one 240-frame stereo block;
    // this keeps a future caller from corrupting every bus.
    let frames = if channels == 0 {
        0
    } else {
        (samples.len() / channels as usize).min(u16::MAX as usize)
    };
    out.extend_from_slice(b"FXP2");
    out.push(bus);
    out.push(channels);
    out.extend_from_slice(&(frames as u16).to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&proof_episode.to_le_bytes());
    for sample in &samples[..frames * channels as usize] {
        out.extend_from_slice(&sanitize(*sample).to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixer_pan_and_solo() {
        let input = vec![1.0f32, 0.0, 0.0, 1.0];
        let mut out = vec![0.0f32; 4];
        mix_strip(&Strip::default(), false, &input, &mut out);
        // Fixed -3 dB pan depth: centre is 0.707 on both sides.
        assert!((out[0] - 0.707).abs() < 0.01 && out[1] == 0.0 && out[2] == 0.0 && (out[3] - 0.707).abs() < 0.01);
        let (cl, cr) = pan_gains(0.0);
        assert!((cl - 0.707).abs() < 0.01 && (cr - 0.707).abs() < 0.01);
        // The -3 dB centre/k constants must stay bit-identical to
        // the runtime powf/ln evaluation they replaced, and the
        // ceiling constant to db_to_gain(-1.0).
        assert_eq!(cl.to_bits(), 0x3f353bef);
        assert_eq!(cr.to_bits(), 0x3f353bef);
        assert_eq!(pan_gains(0.33).0.to_bits(), 0x3f00e21e);
        assert_eq!(pan_gains(0.33).1.to_bits(), 0x3f5d7a0e);
        assert_eq!(master_final_ceiling().to_bits(), db_to_gain(-1.0).to_bits());
        assert_eq!(pan_gains(1.0), (0.0, 1.0));
        let mut out2 = vec![0.0f32; 4];
        mix_strip(&Strip { muted: true, ..Default::default() }, false, &input, &mut out2);
        assert_eq!(out2, vec![0.0; 4]);
        let (l, r) = pan_gains(-1.0);
        assert!(l > 0.99 && r.abs() < 0.01);
        // Hard sides unity/0 at the fixed depth.
        let (l, r) = pan_gains(-1.0);
        assert!((l - 1.0).abs() < 0.01 && r.abs() < 0.01);
        // Dual pan defaults identity; legacy balance preserved exactly.
        assert_eq!(dual_pan_matrix(-1.0, 1.0, 0.0), PanMatrix::IDENTITY);
        let m = dual_pan_matrix(-1.0, 1.0, 0.5);
        assert!((m.ll - 0.5).abs() < 1e-6 && (m.rr - 1.0).abs() < 1e-6 && m.lr == 0.0 && m.rl == 0.0);
        // Narrowing both to centre cross-feeds both channels.
        let n = dual_pan_matrix(0.0, 0.0, 0.0);
        assert!((n.ll - 0.707).abs() < 0.01 && (n.rl - 0.707).abs() < 0.01);
        // Strip with dual knobs mixes cross-channel; without, balance.
        let strip = Strip { pan_left: Some(1.0), pan_right: Some(1.0), ..Default::default() };
        let mut out3 = vec![0.0f32; 2];
        mix_strip(&strip, false, &[1.0, 0.0], &mut out3);
        assert_eq!(out3, vec![0.0, 1.0]);
    }

    #[test]
    fn preamp_percent_is_linear_input_gain() {
        // 100% unity, 50% = -6.0 dB, 200% = +6.0 dB, 398% = +12.0 dB, 0% silence.
        let mut unity = vec![0.25f32, -0.25];
        apply_preamp(&mut unity, 100.0);
        assert_eq!(unity, vec![0.25, -0.25]);
        let mut half = vec![0.5f32, -0.5];
        apply_preamp(&mut half, 50.0);
        assert_eq!(half, vec![0.25, -0.25]);
        let mut double = vec![0.25f32, -0.25];
        apply_preamp(&mut double, 200.0);
        assert_eq!(double, vec![0.5, -0.5]);
        let mut silent = vec![0.5f32, -0.5];
        apply_preamp(&mut silent, 0.0);
        assert_eq!(silent, vec![0.0, 0.0]);
        // 398% = +12.0 dB max; out-of-range clamps to it.
        let mut max = vec![0.25f32];
        apply_preamp(&mut max, 398.0);
        assert_eq!(max, vec![0.995]);
        let mut clamped = vec![0.25f32];
        apply_preamp(&mut clamped, 10_000.0);
        assert_eq!(clamped, vec![0.995]);
    }

    #[test]
    fn loop_gain_guard_bounds_external_plugin_boost() {
        // Plug-in boosts +24 dB internally: output peak 0.25*16.
        // Allowance 0 dB (static loop already at the -12 dB cap):
        // the guarded peak may not exceed the input peak.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![4.0f32, -4.0, 2.0, -2.0];
        let gain = guard.process(0.25, 0.25, 0.0, &mut block);
        assert!(gain < 0.07, "gain={gain}");
        assert!(block_peak(&block) <= 0.25 + 1e-6, "peak={}", block_peak(&block));
        // Allowance is real headroom: with 12 dB allowance a
        // +12 dB plug-in boost passes untouched.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![1.0f32, -1.0];
        assert_eq!(guard.process(0.26, 0.26, 12.0, &mut block), 1.0);
        assert_eq!(block, vec![1.0, -1.0]);
        // Unity plug-in never engages the guard.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32, -0.1];
        assert_eq!(guard.process(0.25, 0.25, 0.0, &mut block), 1.0);
    }

    #[test]
    fn loop_gain_guard_bounds_rms_only_boost() {
        // Heavy compression: peak unchanged (0.25) but RMS raised
        // from a sparse input (peak 0.25, RMS 0.025) to a dense
        // output (RMS 0.25). Peak-only bounding passed this; the
        // RMS ceiling must pull the output RMS back to the input
        // RMS envelope at 0 dB allowance.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32; 480];
        let gain = guard.process(0.25, 0.025, 0.0, &mut block);
        assert!(gain < 0.11, "gain={gain}");
        assert!(block_rms(&block) <= 0.025 + 1e-6, "rms={}", block_rms(&block));
        // Same crest factor in and out: untouched.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32, -0.25];
        assert_eq!(guard.process(0.25, 0.25, 0.0, &mut block), 1.0);
    }

    #[test]
    fn loop_gain_guard_bus_other_contribution_cannot_hide_loop_boost() {
        // Bus sum: fixed send loud (peak/RMS 0.8), loop return
        // quiet (0.05). A plug-in boosting the sum x4 must be
        // bounded by other + loop allowance (0.8 + 0.05 at 0 dB),
        // not by the summed-input envelope scaled by the boost.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![3.4f32, -3.4];
        let gain = guard.process_with_other(0.8, 0.8, 0.0, 0.05, 0.05, 0.0, &mut block);
        assert!(gain < 0.26, "gain={gain}");
        assert!(block_peak(&block) <= 0.85 + 1e-6, "peak={}", block_peak(&block));
        // Fixed send alone at unity passes untouched even while
        // the loop contribution is silent.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.8f32, -0.8];
        assert_eq!(
            guard.process_with_other(0.8, 0.8, 0.0, 0.0, 0.0, 0.0, &mut block),
            1.0
        );
        // Loop component alone is bounded by its own envelope,
        // not by a decayed other envelope from an earlier block
        // beyond the documented decay.
        let mut guard = LoopGainGuard::default();
        let mut loud = vec![0.8f32, -0.8];
        guard.process_with_other(0.8, 0.8, 0.0, 0.0, 0.0, 0.0, &mut loud);
        for _ in 0..400 {
            let mut silent = vec![0.0f32, 0.0];
            guard.process_with_other(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, &mut silent);
        }
        let mut howl = vec![0.5f32, -0.5];
        guard.process_with_other(0.0, 0.0, 0.0, 0.05, 0.05, 0.0, &mut howl);
        assert!(block_peak(&howl) <= 0.051, "peak={}", block_peak(&howl));
    }

    #[test]
    fn loop_gain_guard_silences_self_oscillation_and_decays_tail() {
        // Output from silence (self-oscillating plug-in): no
        // envelope, so the guard silences it instead of letting
        // the loop start from nothing.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.5f32, -0.5];
        guard.process(0.0, 0.0, 0.0, &mut block);
        assert_eq!(block, vec![0.0, 0.0]);
        // Delay tail after the input stops: the envelope holds
        // briefly, then forces the tail down over ~2 s instead
        // of chopping it in one block or sustaining it forever.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.5f32, -0.5];
        guard.process(0.5, 0.5, 0.0, &mut block);
        assert_eq!(block_peak(&block), 0.5);
        let mut previous = 0.5f32;
        for _ in 0..400 {
            let mut tail = vec![0.5f32, -0.5];
            guard.process(0.0, 0.0, 0.0, &mut tail);
            let peak = block_peak(&tail);
            assert!(peak <= previous + 1e-6, "tail grew: {peak} > {previous}");
            previous = peak;
        }
        assert!(previous < 0.001, "tail still {previous} after 2 s");
    }

    #[test]
    fn loop_gain_guard_negative_allowance_binds() {
        // Chain built-ins book -24 dB, so the measured chain
        // allowance under the -12 dB loop cap is -12 dB. An
        // external +24 dB makeup brings the chain output back
        // to the input level (unity chain, 0 dB loop): the
        // guard must pull it to input - 12 dB, not pass it at
        // the old max(0.0) clamp.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32, -0.25];
        let gain = guard.process(0.25, 0.25, -12.0, &mut block);
        assert!(gain < 0.26, "gain={gain}");
        assert!(
            block_peak(&block) <= 0.25 * db_to_gain(-12.0) + 1e-6,
            "peak={}",
            block_peak(&block)
        );
        // A chain actually delivering its booked -24 dB passes
        // untouched (it is 12 dB under its allowance).
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25 * db_to_gain(-24.0); 2];
        assert_eq!(guard.process(0.25, 0.25, -12.0, &mut block), 1.0);
        // Absurd stacked bounds stay finite, never NaN/inf gain.
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32, -0.25];
        assert_eq!(guard.process(0.25, 0.25, 1_500.0, &mut block), 1.0);
        let mut guard = LoopGainGuard::default();
        let mut block = vec![0.25f32, -0.25];
        guard.process(0.25, 0.25, f32::NEG_INFINITY, &mut block);
        assert_eq!(block, vec![0.0, 0.0]);
    }

    #[test]
    fn resample_96k_to_48k_halves_frames_and_keeps_pitch() {
        let mut resampler = Resampler::new(96_000);
        // 440 Hz sine at 96 kHz, 0.1 s.
        let mut input = Vec::new();
        for i in 0..9600 {
            let s = (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 96_000.0).sin() * 0.5;
            input.push(s);
            input.push(s);
        }
        let mut out = Vec::new();
        resampler.process(&input, 2, 0, &mut out);
        let frames = out.len() / 2;
        assert!((frames as i64 - 4800).abs() < 64, "frames={frames}");
        // Zero crossings ~ 2*440*0.1 = 88.
        let crossings = out
            .chunks_exact(2)
            .zip(out.chunks_exact(2).skip(1))
            .filter(|(a, b)| a[0] <= 0.0 && b[0] > 0.0)
            .count();
        assert!((crossings as i64 - 44).abs() <= 2, "crossings={crossings}");
        assert!(peak_db(&out) > -12.0);
    }

    #[test]
    fn resample_rate_change_does_not_crash() {
        let mut resampler = Resampler::new(44_100);
        let mut out = Vec::new();
        resampler.process(&vec![0.1f32; 4410 * 2], 2, 0, &mut out);
        resampler.set_input_rate(96_000);
        resampler.process(&vec![0.1f32; 9600 * 2], 2, 0, &mut out);
        resampler.set_input_rate(48_000);
        resampler.process(&vec![0.1f32; 4800 * 2], 2, 0, &mut out);
        assert!(!out.is_empty());
        assert!(out.iter().all(|s| s.is_finite()));
    }

    #[test]
    fn drift_controller_primes_then_corrects_both_directions() {
        let mut controller = DriftController::new(960);
        // Startup fill below target is not a slow clock.
        assert_eq!(controller.update(100), 0.0);
        assert_eq!(controller.update(959), 0.0);
        // Primed at target; fill growing (fast capture clock) must
        // produce a positive correction (consume input faster).
        let mut ppm = 0.0;
        for _ in 0..200 {
            ppm = controller.update(1200);
        }
        assert!(ppm > 500.0 && ppm <= 2000.0, "ppm={ppm}");
        // Fill draining (slow clock) reverses the correction.
        for _ in 0..400 {
            ppm = controller.update(600);
        }
        assert!(ppm < -500.0 && ppm >= -2000.0, "ppm={ppm}");
        // Inside the deadband the correction decays toward zero.
        for _ in 0..400 {
            ppm = controller.update(960);
        }
        assert!(ppm.abs() < 50.0, "ppm={ppm}");
    }

    #[test]
    fn resampler_drift_correction_changes_frame_count() {
        // +2000 ppm consumes input faster: fewer output frames from
        // the same input than the uncorrected resampler.
        let input = vec![0.1f32; 48_000 * 2];
        let mut plain = Resampler::new(48_000);
        let mut plain_out = Vec::new();
        plain.process(&input, 2, 0, &mut plain_out);
        let mut corrected = Resampler::new(48_000);
        corrected.set_drift_ppm(2000.0);
        let mut corrected_out = Vec::new();
        corrected.process(&input, 2, 0, &mut corrected_out);
        assert!(corrected_out.len() < plain_out.len(), "{} vs {}", corrected_out.len(), plain_out.len());
        assert!(corrected_out.iter().all(|s| s.is_finite()));
        // Bogus corrections clamp instead of pitch-shifting.
        corrected.set_drift_ppm(f64::NAN);
        assert_eq!(corrected.drift_ppm(), 0.0);
        corrected.set_drift_ppm(1e9);
        assert_eq!(corrected.drift_ppm(), 2000.0);
    }

    #[test]
    fn sinc_kernel_weights_match_direct_formula() {
        // The angle-addition kernel must reproduce the direct
        // per-tap sin/cos formula it replaced (optimization must
        // not change the audio).
        for cutoff in [1.0, 0.5, 0.75] {
            let kernel = SincKernel::new(cutoff);
            for frac in [0.0, 0.25, 0.5, 0.999, 0.123_456] {
                let weights = kernel.weights(frac);
                for (i, k) in (-(SINC_RADIUS as i64)..=(SINC_RADIUS as i64)).enumerate() {
                    let x = frac - k as f64;
                    let sinc = if x.abs() < 1e-9 {
                        cutoff
                    } else {
                        (std::f64::consts::PI * cutoff * x).sin() / (std::f64::consts::PI * x)
                    };
                    let t = (k as f64 / SINC_RADIUS as f64 + 1.0) / 2.0;
                    let window = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * t).cos()
                        + 0.08 * (4.0 * std::f64::consts::PI * t).cos();
                    let direct = sinc * window;
                    assert!(
                        (weights[i] - direct).abs() < 1e-12,
                        "cutoff={cutoff} frac={frac} k={k}: {} vs {direct}",
                        weights[i]
                    );
                }
            }
        }
    }

    #[test]
    fn silence_detector_warns_after_threshold_time() {
        let mut detector = SilenceDetector::new();
        assert!(!detector.observe(&[0.0, 0.0], 0));
        assert!(!detector.observe(&[0.0, 0.0], 2999));
        assert!(detector.observe(&[0.0, 0.0], 3000));
        assert!(!detector.observe(&[0.5, 0.5], 3001));
    }

    #[test]
    fn framing_roundtrip_header() {
        let mut out = Vec::new();
        encode_pcm_frame(252, 2, 7, 41, &[0.5, -0.5, 0.25, -0.25], &mut out);
        assert_eq!(&out[0..4], b"FXP2");
        assert_eq!(out[4], 252);
        assert_eq!(out[5], 2);
        assert_eq!(u16::from_le_bytes([out[6], out[7]]), 2);
        assert_eq!(u32::from_le_bytes([out[8], out[9], out[10], out[11]]), 7);
        // Proof-episode stamp: main drops share frames whose
        // stamp is not the current Proven episode.
        assert_eq!(u32::from_le_bytes([out[12], out[13], out[14], out[15]]), 41);
        assert_eq!(out.len(), 16 + 16);
    }

    #[test]
    fn meter_peak_and_rms_stay_finite_on_faulted_blocks() {
        // An infinite sample must not produce +inf dB (serde_json
        // would emit it as null in meter events); NaN is ignored.
        assert_eq!(peak_db(&[f32::INFINITY, 0.0]), 120.0);
        assert_eq!(peak_db_channel(&[0.0, f32::NEG_INFINITY], 1), 120.0);
        assert!((peak_db(&[f32::NAN, 0.5]) - -6.0206).abs() < 0.001);
        assert_eq!(peak_db(&[f32::NAN]), -120.0);
        assert!(peak_db(&[1e30]).is_finite());
        // RMS of finite-but-huge samples must not overflow to
        // inf (the loop-gain guard divides by it / bounds by it).
        let rms = block_rms(&[1e20, -1e20]);
        assert!(rms.is_finite() && (rms / 1e20 - 1.0).abs() < 0.001, "rms={rms}");
        assert_eq!(block_rms(&[f32::INFINITY, f32::NAN]), 0.0);
        // A bogus pair start reads as silence, never panics.
        let mut resampler = Resampler::new(48_000);
        let mut out = Vec::new();
        resampler.process(&vec![0.5f32; 480 * 2], 2, usize::MAX, &mut out);
        assert!(out.iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn delay_line_delays() {
        let mut delay = DelayLine::new(4800);
        delay.set_delay_frames(2);
        let mut buf = vec![1.0f32, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        delay.process(&mut buf);
        assert_eq!(buf[4], 1.0);
    }

    #[test]
    fn delay_line_max_is_reachable_and_zero_delay_keeps_buffer_fresh() {
        // The declared maximum delay must actually apply (the
        // buffer carries the write slot too).
        let mut delay = DelayLine::new(4);
        delay.set_delay_frames(4);
        let mut buf = vec![0.0f32; 12];
        buf[0] = 1.0;
        buf[1] = 1.0;
        delay.process(&mut buf);
        assert_eq!(buf[8], 1.0, "4-frame delay in a 4-frame line: {buf:?}");
        // Running at delay 0 (what main now does instead of
        // freezing the line) is exact passthrough and keeps the
        // buffer current: re-enabling compensation yields audio
        // from the delay ago, never stale audio from before the
        // compensation switched off.
        let mut delay = DelayLine::new(4800);
        delay.set_delay_frames(2);
        let mut old = vec![0.9f32; 480];
        delay.process(&mut old);
        delay.set_delay_frames(0);
        // The retarget crossfades for 480 frames; from its last
        // frame on, delay 0 is bit-exact passthrough again.
        let mut fresh: Vec<f32> =
            (0..960).flat_map(|i| [i as f32 / 10_000.0; 2]).collect();
        let expect = fresh.clone();
        delay.process(&mut fresh);
        assert_eq!(fresh[479 * 2..], expect[479 * 2..], "settled delay 0 not exact");
        delay.set_delay_frames(2);
        let mut next: Vec<f32> =
            (960..1440).flat_map(|i| [i as f32 / 10_000.0; 2]).collect();
        delay.process(&mut next);
        // Settled, two frames back is the fresh ramp, never the
        // old 0.9 the buffer held before compensation went off.
        assert_eq!(next[479 * 2], (960 + 479 - 2) as f32 / 10_000.0, "stale tap");
        assert!(next.iter().all(|sample| *sample < 0.2), "old audio replayed");
    }

    #[test]
    fn resampler_sinc_to_fast_transition_never_reemits_frames() {
        // Drift correction decaying under 1 ppm switches the
        // 48 kHz resampler from sinc back to the raw fast path.
        // History then still holds SINC_RADIUS already-emitted
        // lookback frames; draining from 0 re-emitted them (a
        // backward jump and more output frames than input).
        let ramp = |from: usize, n: usize| -> Vec<f32> {
            (from..from + n).flat_map(|i| [i as f32 * 0.0001; 2]).collect()
        };
        let mut resampler = Resampler::new(48_000);
        resampler.set_drift_ppm(2000.0);
        let mut out = Vec::new();
        resampler.process(&ramp(0, 4800), 2, 0, &mut out);
        resampler.set_drift_ppm(0.0);
        resampler.process(&ramp(4800, 4800), 2, 0, &mut out);
        let frames = out.len() / 2;
        // +2000 ppm consumes input faster, then 1:1: output can
        // never exceed the 9600 input frames (the bug gave 9607).
        // Missing are only the drift (~10 frames) and the
        // constant 17-frame lookahead latency both paths hold.
        assert!(frames <= 9600 - 17 && frames >= 9600 - 17 - 20, "frames={frames}");
        // A rising ramp never jumps backward by more than a
        // frame's worth at the transition (the bug jumped back
        // ~17 frames = 0.0017).
        let left: Vec<f32> = out.iter().step_by(2).copied().collect();
        let worst_back = left
            .windows(2)
            .map(|w| w[0] - w[1])
            .fold(0.0f32, f32::max);
        assert!(worst_back < 0.0002, "backward jump {worst_back}");
        // Absurd reported rates clamp instead of wedging the
        // capture thread in the sinc loop.
        let mut bogus = Resampler::new(0);
        let mut bogus_out = Vec::new();
        bogus.process(&ramp(0, 480), 2, 0, &mut bogus_out);
        assert!(bogus_out.len() / 2 <= 480 * 12 + 64, "{}", bogus_out.len() / 2);
    }

    #[test]
    fn resampler_fast_sinc_transitions_have_no_latency_step() {
        // Both paths hold the same 17-frame lookahead, so a
        // 480-frame packet yields ~480 frames on every packet
        // after the first, whichever side of the 1 ppm threshold
        // the drift correction sits. The zero-latency fast path
        // gave 463 on fast->sinc and 496/497 on sinc->fast: a
        // 17-frame latency (and ring-fill) step per transition.
        let packet = vec![0.1f32; 480 * 2];
        let mut resampler = Resampler::new(48_000);
        let mut counts = Vec::new();
        for ppm in [0.0, 0.0, 2000.0, 2000.0, 0.0, 0.0, -2000.0, -2000.0, 0.0, 0.0] {
            resampler.set_drift_ppm(ppm);
            let mut out = Vec::new();
            resampler.process(&packet, 2, 0, &mut out);
            counts.push(out.len() / 2);
        }
        // First packet pays the constant latency once.
        assert_eq!(counts[0], 480 - 17, "counts={counts:?}");
        // +-2000 ppm sinc packets differ by at most the drift
        // itself (~1 frame per packet); no 17-frame step.
        for count in &counts[1..] {
            assert!((478..=482).contains(count), "counts={counts:?}");
        }
        // Small packets after a sinc stretch neither lose nor
        // duplicate frames: total out is total in minus the
        // constant latency (drift 0 here).
        let mut resampler = Resampler::new(48_000);
        resampler.set_drift_ppm(2000.0);
        let mut out = Vec::new();
        resampler.process(&vec![0.1f32; 480 * 2], 2, 0, &mut out);
        resampler.set_drift_ppm(0.0);
        let before = out.len() / 2;
        for _ in 0..100 {
            resampler.process(&vec![0.1f32; 10 * 2], 2, 0, &mut out);
        }
        let small_total = out.len() / 2 - before;
        assert!((995..=1000).contains(&small_total), "small_total={small_total}");
    }

    #[test]
    fn drift_closed_loop_settles_without_limit_cycle() {
        // Closed loop at the real ring target: 480-frame
        // packets, engine consumes 480 per packet, one +60
        // frame jitter bump, perfect capture clock. The
        // zero-latency fast path limit-cycled at ~1 Hz forever
        // (each sinc->fast release stepped fill +17, outside
        // the +-4.8 deadband, re-engaging sinc); constant
        // latency settles: correction decays to zero, stays
        // fast, fill steady inside the deadband.
        let packet = vec![0.1f32; 480 * 2];
        let mut resampler = Resampler::new(48_000);
        let mut warmup = Vec::new();
        resampler.process(&packet, 2, 0, &mut warmup);
        let mut controller = DriftController::new(240);
        let mut fill: i64 = 240;
        let mut transitions = 0usize;
        let mut was_fast = true;
        let mut ppm = 0.0;
        for interval in 0..20_000 {
            if interval == 10 {
                fill += 60;
            }
            ppm = controller.update(fill.max(0) as usize);
            resampler.set_drift_ppm(ppm);
            let fast = ppm.abs() < 1.0;
            if fast != was_fast {
                transitions += 1;
                was_fast = fast;
            }
            let mut out = Vec::new();
            resampler.process(&packet, 2, 0, &mut out);
            fill += out.len() as i64 / 2 - 480;
        }
        assert!(transitions <= 4, "transitions={transitions}");
        assert!(ppm.abs() < 1.0, "ppm={ppm}");
        assert!((232..=248).contains(&fill), "fill={fill}");
    }

    fn sine_stereo(freq: f32, amp: f32, frames: usize) -> Vec<f32> {
        let mut buf = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let s = (2.0 * std::f32::consts::PI * freq * i as f32 / SAMPLE_RATE as f32).sin() * amp;
            buf.push(s);
            buf.push(s);
        }
        buf
    }

    fn rms_left(buf: &[f32]) -> f32 {
        let frames = buf.len() / 2;
        let sum: f32 = buf.iter().step_by(2).map(|s| s * s).sum();
        (sum / frames.max(1) as f32).sqrt()
    }

    #[test]
    fn builtin_impulse_latency_is_zero() {
        // First nonzero output frame must be index 0 for every kind.
        let mut eq_params = EqParams::default();
        eq_params.sections[1].gain_db = 12.0;
        eq_params.sections[0].enabled = true;
        let cases = [
            BuiltinParams::Eq(eq_params),
            BuiltinParams::Compressor(CompressorParams::default()),
            BuiltinParams::Gain(GainParams { limiter_enabled: true, ..Default::default() }),
            BuiltinParams::Gate(GateParams::default()),
        ];
        for params in cases {
            let kind = params.kind();
            let mut processor = BuiltinProcessor::new(params);
            assert_eq!(processor.latency_samples(), 0, "{kind:?}");
            let mut buf = vec![0.0f32; 64 * 2];
            buf[0] = 0.5;
            buf[1] = 0.5;
            processor.process(&mut buf);
            let first_nonzero = buf
                .chunks_exact(2)
                .position(|frame| frame[0] != 0.0 || frame[1] != 0.0);
            assert_eq!(first_nonzero, Some(0), "{kind:?} buf[0]={}", buf[0]);
        }
    }

    #[test]
    fn builtin_eq_defaults_are_hp_peaking_lp() {
        let params = EqParams::default();
        let types: Vec<u8> = params.sections.iter().map(|s| s.filter_type).collect();
        assert_eq!(types, vec![EQ_TYPE_HIGH_PASS, EQ_TYPE_PEAKING, EQ_TYPE_LOW_PASS]);
        let enabled: Vec<bool> = params.sections.iter().map(|s| s.enabled).collect();
        assert_eq!(enabled, vec![false, true, false]);
        let freqs: Vec<f32> = params.sections.iter().map(|s| s.freq).collect();
        assert_eq!(freqs, vec![80.0, 1000.0, 18_000.0]);
        for section in params.sections {
            assert_eq!(section.gain_db, 0.0);
            assert_eq!(section.q, 0.707);
            assert_eq!(section.slope, 12);
        }
        assert_eq!(params.output_trim_db, 0.0);
        // Invalid type codes fall back to that position's default;
        // slopes snap to 12 or 24.
        let mut invalid = EqParams::default();
        invalid.sections[0].filter_type = 9;
        invalid.sections[1].filter_type = 9;
        invalid.sections[2].filter_type = 9;
        invalid.sections[0].slope = 18;
        invalid.sections[2].slope = 99;
        let invalid = invalid.sanitized();
        assert_eq!(invalid.sections[0].filter_type, EQ_TYPE_HIGH_PASS);
        assert_eq!(invalid.sections[1].filter_type, EQ_TYPE_PEAKING);
        assert_eq!(invalid.sections[2].filter_type, EQ_TYPE_LOW_PASS);
        assert_eq!(invalid.sections[0].slope, 12);
        assert_eq!(invalid.sections[2].slope, 24);
    }


    #[test]
    #[ignore = "bench: cargo test --release bench_pan_and_ceiling -- --ignored --nocapture"]
    fn bench_pan_and_ceiling() {
        // Median of 5 runs; pan matrix construction (config/plan
        // rate) and the per-block Master ceiling.
        let mut pan_times = Vec::new();
        for _ in 0..5 {
            let t = std::time::Instant::now();
            let mut acc = 0.0f32;
            for i in 0..200_000 {
                let pan = (i % 201) as f32 / 100.0 - 1.0;
                let m = dual_pan_matrix(pan, -pan, pan * 0.5);
                acc += m.ll + m.rr;
            }
            std::hint::black_box(acc);
            pan_times.push(t.elapsed());
        }
        pan_times.sort();
        eprintln!("dual_pan_matrix median {:?} per call", pan_times[2] / 200_000);
        let mut ceiling_times = Vec::new();
        for _ in 0..5 {
            let mut block: Vec<f32> = (0..480).map(|i| (i as f32 / 480.0) - 0.5).collect();
            let t = std::time::Instant::now();
            for _ in 0..200_000 {
                std::hint::black_box(apply_master_final_ceiling(&mut block));
            }
            ceiling_times.push(t.elapsed());
        }
        ceiling_times.sort();
        eprintln!(
            "apply_master_final_ceiling median {:?} per 480-sample block",
            ceiling_times[2] / 200_000
        );
    }

    #[test]
    #[ignore]
    fn bench_builtin_silence() {
        for (name, params) in [
            ("eq", BuiltinParams::Eq(EqParams::default())),
            ("gate", BuiltinParams::Gate(GateParams::default())),
            ("comp", BuiltinParams::Compressor(CompressorParams::default())),
            ("gain", BuiltinParams::Gain(GainParams::default())),
        ] {
            let mut p = BuiltinProcessor::new(params);
            let mut block = vec![0.0f32; 480];
            let t = std::time::Instant::now();
            for _ in 0..200_000 { p.process(&mut block); }
            eprintln!("{name}: {:?} per 5ms block x12 = {:.2}% core", t.elapsed()/200_000, t.elapsed().as_secs_f64()/200_000.0*12.0/0.005*100.0);
        }
    }

    #[test]
    fn builtin_eq_default_is_exact_passthrough() {
        // Efficiency fast path: settled identity-transfer biquads
        // (disabled sections, peaking at 0 dB) must not alter a
        // single sample, including after a parameter excursion
        // returns to the default and coefficients settle.
        let input = sine_stereo(440.0, 0.5, 4800);
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(EqParams::default()));
        let mut buf = input.clone();
        eq.process(&mut buf);
        assert_eq!(buf, input);
        let mut boosted = EqParams::default();
        boosted.sections[1].gain_db = 12.0;
        eq.set_params(&BuiltinParams::Eq(boosted));
        let mut buf = input.clone();
        eq.process(&mut buf);
        assert_ne!(buf, input);
        eq.set_params(&BuiltinParams::Eq(EqParams::default()));
        // Let coefficients and state settle on silence, then the
        // passthrough must be exact again.
        let mut silence = vec![0.0f32; 96_000];
        eq.process(&mut silence);
        let mut buf = input.clone();
        eq.process(&mut buf);
        for (out, dry) in buf.iter().zip(input.iter()) {
            assert!((out - dry).abs() < 1e-4, "out {out} dry {dry}");
        }
    }

    fn eq_steady_gain_db(params: EqParams, freq: f32) -> f32 {
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let input = sine_stereo(freq, 0.05, SAMPLE_RATE as usize);
        let mut buf = input.clone();
        eq.process(&mut buf);
        let half = buf.len() / 2;
        20.0 * (rms_left(&buf[half..]) / rms_left(&input[half..])).log10()
    }

    #[test]
    fn builtin_eq_peaking_gain_and_hp_attenuation() {
        // +12 dB peaking (section 2) at 1 kHz: steady gain ~ +12 dB.
        let mut params = EqParams::default();
        params.sections[1].gain_db = 12.0;
        let gain = eq_steady_gain_db(params, 1000.0);
        assert!((gain - 12.0).abs() < 1.0, "gain={gain}");

        // 24 dB/oct high-pass (section 1) at 200 Hz strongly
        // attenuates a 50 Hz sine.
        let mut hp_params = EqParams::default();
        hp_params.sections[0].enabled = true;
        hp_params.sections[0].freq = 200.0;
        hp_params.sections[0].slope = 24;
        let gain = eq_steady_gain_db(hp_params, 50.0);
        assert!(gain < -30.0, "hp gain={gain}");
    }

    #[test]
    fn eq_resonance_peak_bounds_the_real_filter() {
        // No resonance at or under Butterworth Q, either slope:
        // default sections book exactly 0.
        for slope in [12, 24] {
            assert_eq!(eq_resonance_peak_db(0.707, slope), 0.0);
            assert_eq!(eq_resonance_peak_db(0.1, slope), 0.0);
        }
        // The bound must cover the REAL digital filter's steady
        // gain at the cutoff (where it is Q by construction)
        // without grossly over-booking it, and the peak a little
        // past the cutoff for moderate Q.
        for (q, slope) in [(18.0f32, 12u8), (18.0, 24), (2.0, 12), (2.0, 24), (1.0, 24)] {
            let bound = eq_resonance_peak_db(q, slope);
            let mut params = EqParams::default();
            params.sections[1].enabled = false;
            params.sections[0].enabled = true;
            params.sections[0].freq = 1000.0;
            params.sections[0].q = q;
            params.sections[0].slope = slope;
            for freq in [900.0, 1000.0, 1050.0, 1100.0, 1300.0] {
                let measured = eq_steady_gain_db(params, freq);
                assert!(
                    measured <= bound + 0.2,
                    "Q={q} slope={slope} f={freq}: measured {measured} dB over bound {bound}"
                );
            }
            let at_cutoff = eq_steady_gain_db(params, 1000.0);
            assert!(
                bound <= at_cutoff + 2.0,
                "Q={q} slope={slope}: bound {bound} grossly over cutoff gain {at_cutoff}"
            );
        }
        // Headline number: Q 18 is about +25 dB, not 0.
        assert!((eq_resonance_peak_db(18.0, 12) - 25.11).abs() < 0.1);
    }

    #[test]
    fn builtin_eq_three_peaking_sections() {
        // All three sections switched to peaking: each boosts its
        // own centre frequency.
        let mut params = EqParams::default();
        for (section, freq) in params.sections.iter_mut().zip([200.0, 1000.0, 5000.0]) {
            section.filter_type = EQ_TYPE_PEAKING;
            section.enabled = true;
            section.freq = freq;
            section.gain_db = 9.0;
            section.q = 1.0;
        }
        for freq in [200.0, 1000.0, 5000.0] {
            let gain = eq_steady_gain_db(params, freq);
            assert!(gain > 7.0, "three-peaking gain at {freq} Hz = {gain} dB");
        }
        // Between centres the boost is much smaller.
        let between = eq_steady_gain_db(params, 450.0);
        assert!(between < 6.0, "between-centres gain={between}");
    }

    #[test]
    fn builtin_eq_any_type_combination() {
        // Reversed order low-pass -> high-pass -> peaking still
        // works as a series chain: lows and highs are cut, the
        // peaking centre is boosted.
        let mut params = EqParams::default();
        params.sections[0].filter_type = EQ_TYPE_LOW_PASS;
        params.sections[0].enabled = true;
        params.sections[0].freq = 8000.0;
        params.sections[0].slope = 24;
        params.sections[1].filter_type = EQ_TYPE_HIGH_PASS;
        params.sections[1].enabled = true;
        params.sections[1].freq = 150.0;
        params.sections[1].slope = 24;
        params.sections[2].filter_type = EQ_TYPE_PEAKING;
        params.sections[2].enabled = true;
        params.sections[2].freq = 1000.0;
        params.sections[2].gain_db = 9.0;
        assert!(eq_steady_gain_db(params, 40.0) < -20.0);
        assert!(eq_steady_gain_db(params, 16_000.0) < -10.0);
        assert!(eq_steady_gain_db(params, 1000.0) > 7.0);

        // Two high-passes plus a low-pass (no peaking at all).
        let mut params = EqParams::default();
        for section in params.sections.iter_mut() {
            section.enabled = true;
        }
        params.sections[0].freq = 100.0;
        params.sections[1].filter_type = EQ_TYPE_HIGH_PASS;
        params.sections[1].freq = 200.0;
        params.sections[2].freq = 6000.0;
        assert!(eq_steady_gain_db(params, 50.0) < -20.0);
        assert!(eq_steady_gain_db(params, 1000.0).abs() < 1.5);
        assert!(eq_steady_gain_db(params, 15_000.0) < -12.0);
    }

    #[test]
    fn builtin_eq_type_switch_is_click_free_and_stable() {
        // Steady 1 kHz sine; cycle every section through
        // peaking (+6 dB each) -> high-pass -> low-pass mid-signal.
        // Coefficient smoothing with preserved state must keep
        // sample-to-sample steps bounded (no click) and finite.
        let mut params = EqParams::default();
        for section in params.sections.iter_mut() {
            section.enabled = true;
            section.freq = 1000.0;
            section.gain_db = 6.0;
            section.q = 2.0;
            section.slope = 24;
        }
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let mut previous = 0.0f32;
        let mut max_step = 0.0f32;
        let mut phase = 0usize;
        for round in 0..12 {
            let filter_type = [EQ_TYPE_PEAKING, EQ_TYPE_HIGH_PASS, EQ_TYPE_LOW_PASS][round % 3];
            for section in params.sections.iter_mut() {
                section.filter_type = filter_type;
            }
            assert!(eq.set_params(&BuiltinParams::Eq(params)));
            // 20 ms per type, phase-continuous input.
            let mut buf = Vec::with_capacity(960 * 2);
            for i in 0..960 {
                let s = (2.0 * std::f32::consts::PI * 1000.0 * (phase + i) as f32
                    / SAMPLE_RATE as f32)
                    .sin()
                    * 0.1;
                buf.push(s);
                buf.push(s);
            }
            phase += 960;
            eq.process(&mut buf);
            for frame in buf.chunks_exact(2) {
                assert!(frame[0].is_finite() && frame[0].abs() <= 1.5);
                max_step = max_step.max((frame[0] - previous).abs());
                previous = frame[0];
            }
        }
        // The boosted sine itself steps up to ~0.11/sample at
        // +18 dB total boost; a click would step far beyond the
        // signal slope. Bound generously but below a discontinuity.
        assert!(max_step < 0.25, "max_step={max_step}");

        // Constant input switched high-pass <-> low-pass: output
        // must glide, never jump.
        let mut params = EqParams::default();
        params.sections[0].enabled = true;
        params.sections[0].freq = 500.0;
        params.sections[1].enabled = false;
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        // Warm up on the constant input first so the input's own
        // onset step is not counted as a switch click.
        let mut warmup = vec![0.5f32; 4800 * 2];
        eq.process(&mut warmup);
        let mut previous = warmup[warmup.len() - 2];
        let mut max_step = 0.0f32;
        for round in 0..6 {
            params.sections[0].filter_type =
                if round % 2 == 0 { EQ_TYPE_LOW_PASS } else { EQ_TYPE_HIGH_PASS };
            assert!(eq.set_params(&BuiltinParams::Eq(params)));
            let mut buf = vec![0.5f32; 4800 * 2];
            eq.process(&mut buf);
            for frame in buf.chunks_exact(2) {
                assert!(frame[0].is_finite());
                max_step = max_step.max((frame[0] - previous).abs());
                previous = frame[0];
            }
        }
        assert!(max_step < 0.02, "dc max_step={max_step}");
    }

    #[test]
    fn builtin_compressor_static_curve() {
        // Peak detector, sine amp 0.5 (-6.02 dB), threshold -18,
        // ratio 3, knee 6: over threshold by ~12 dB (past the knee),
        // GR ~ -(1 - 1/3) * 11.98 ~ -8.0 dB.
        let mut comp =
            BuiltinProcessor::new(BuiltinParams::Compressor(CompressorParams::default()));
        let mut buf = sine_stereo(1000.0, 0.5, SAMPLE_RATE as usize * 2);
        comp.process(&mut buf);
        let gr = comp.gain_reduction_db();
        assert!((gr - (-8.0)).abs() < 1.0, "peak gr={gr}");
        assert!(!comp.clip());

        // RMS detector: sine RMS is -9.03 dB, GR ~ -(2/3) * 8.97 ~ -6.0 dB.
        let rms_params = CompressorParams { rms: true, ..Default::default() };
        let mut comp = BuiltinProcessor::new(BuiltinParams::Compressor(rms_params));
        let mut buf = sine_stereo(1000.0, 0.5, SAMPLE_RATE as usize * 2);
        comp.process(&mut buf);
        let gr = comp.gain_reduction_db();
        assert!((gr - (-6.0)).abs() < 1.5, "rms gr={gr}");
    }

    #[test]
    fn builtin_gain_limiter_ceiling_never_exceeded_and_clip_flag() {
        // Defaults: limiter off (transparent gain), attack
        // 0.01 ms / release 100 ms. Enabled:
        // cap = min(ceiling -1, threshold -3) = -3 dBFS.
        let defaults = GainParams::default();
        assert!(!defaults.limiter_enabled);
        assert_eq!(defaults.limiter_ceiling_db, -1.0);
        assert_eq!(defaults.limiter_threshold_db, -3.0);
        assert_eq!(defaults.limiter_attack_ms, 0.01);
        assert_eq!(defaults.limiter_release_ms, 100.0);
        assert_eq!(BuiltinKind::from_name("limiter"), None);
        let params = GainParams { limiter_enabled: true, ..defaults };
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let mut buf = sine_stereo(440.0, 0.9, SAMPLE_RATE as usize);
        gain.process(&mut buf);
        // 0.01 ms attack settles within a few samples; the
        // settled tail never exceeds the cap.
        let peak = buf[buf.len() - 4800..]
            .iter()
            .fold(0.0f32, |a, s| a.max(s.abs()));
        assert!(peak <= db_to_gain(-3.0) + 0.01, "peak={peak}");
        assert!(gain.gain_reduction_db() < 0.0);
        assert!(!gain.clip(), "0.9 peak is below 0 dBFS clip");

        // Gain stage feeds the limiter: +12 dB into ceiling -1.
        let params = GainParams {
            gain_db: 12.0,
            limiter_enabled: true,
            limiter_ceiling_db: -1.0,
            limiter_threshold_db: 0.0,
            ..Default::default()
        };
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let mut buf = sine_stereo(440.0, 0.5, SAMPLE_RATE as usize);
        gain.process(&mut buf);
        let peak = buf[buf.len() - 4800..]
            .iter()
            .fold(0.0f32, |a, s| a.max(s.abs()));
        assert!(peak <= db_to_gain(-1.0) + 0.01, "peak={peak}");
        assert!(gain.clip(), "pre-limiter +12 dB peak exceeds 0 dBFS");

        // Limiter off: no GR, gain passes (clip only).
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(GainParams {
            gain_db: 12.0,
            ..Default::default()
        }));
        let mut buf = sine_stereo(440.0, 0.5, 4800);
        gain.process(&mut buf);
        assert_eq!(gain.gain_reduction_db(), 0.0);
        assert!(gain.clip());

        // Sanitized ranges match TS/editor.
        let clamped = GainParams {
            limiter_ceiling_db: 3.0,
            limiter_threshold_db: -99.0,
            limiter_attack_ms: 999_999.0,
            limiter_release_ms: 99_999_999.0,
            ..Default::default()
        }
        .sanitized();
        assert_eq!(clamped.limiter_ceiling_db, 0.0);
        assert_eq!(clamped.limiter_threshold_db, -24.0);
        assert_eq!(clamped.limiter_attack_ms, 100.0);
        assert_eq!(clamped.limiter_release_ms, 1000.0);
        let clamped = GainParams {
            limiter_attack_ms: -5.0,
            limiter_release_ms: -5.0,
            ..Default::default()
        }
        .sanitized();
        assert_eq!(clamped.limiter_attack_ms, 0.01);
        assert_eq!(clamped.limiter_release_ms, 1.0);
    }

    #[test]
    fn builtin_gain_limiter_attack_release_milliseconds_minimums() {
        // Attack 0.01 ms (minimum): settles within a few
        // samples. Attack 1 ms: first frames overshoot the
        // cap, then settle onto it.
        let make = |attack_ms: f32, release_ms: f32| {
            let params = GainParams {
                limiter_enabled: true,
                limiter_ceiling_db: -3.0,
                limiter_threshold_db: 0.0,
                limiter_attack_ms: attack_ms,
                limiter_release_ms: release_ms,
                ..Default::default()
            };
            BuiltinProcessor::new(BuiltinParams::Gain(params))
        };
        let cap = db_to_gain(-3.0);
        let mut gain = make(0.01, 100.0);
        let mut buf = vec![0.9f32; 4800 * 2];
        gain.process(&mut buf);
        let tail_peak = buf[buf.len() - 200..].iter().fold(0.0f32, |a, s| a.max(s.abs()));
        assert!(tail_peak <= cap + 1e-4, "settled tail peak={tail_peak}");
        assert!(gain.gain_reduction_db() < -1.0);

        let mut gain = make(1.0, 100.0);
        let mut buf = vec![0.9f32; 4800 * 2];
        gain.process(&mut buf);
        assert!(buf[0] > cap, "slow attack overshoots first frame: {}", buf[0]);
        let tail_peak = buf[buf.len() - 200..].iter().fold(0.0f32, |a, s| a.max(s.abs()));
        assert!(tail_peak <= cap + 1e-4, "settled tail peak={tail_peak}");

        // Release 1 ms (minimum) recovers quickly; long
        // release holds GR.
        let mut gain = make(0.01, 1.0);
        let mut burst = vec![0.9f32; 4800 * 2];
        gain.process(&mut burst);
        assert!(gain.gain_reduction_db() < -1.0);
        let mut quiet = vec![0.001f32; 4800 * 2];
        gain.process(&mut quiet);
        assert!(gain.gain_reduction_db() > -0.1, "1 ms release recovers");
        let mut gain = make(0.01, 1000.0);
        let mut burst = vec![0.9f32; 4800 * 2];
        gain.process(&mut burst);
        let mut quiet = vec![0.001f32; 4800 * 2];
        gain.process(&mut quiet);
        assert!(gain.gain_reduction_db() < -1.0, "long release holds GR");
    }

    #[test]
    fn builtin_gain_limiter_release_avoids_excessive_pumping() {
        let params = GainParams {
            limiter_enabled: true,
            limiter_ceiling_db: -12.0,
            limiter_threshold_db: 0.0,
            ..Default::default()
        };
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let input = sine_stereo(50.0, 0.9, SAMPLE_RATE as usize * 2);
        let mut gr_min = 0.0f32;
        let mut gr_max = f32::NEG_INFINITY;
        for (index, block) in input.chunks(48 * 2).enumerate() {
            let mut buf = block.to_vec();
            gain.process(&mut buf);
            let peak = buf.iter().fold(0.0f32, |acc, s| acc.max(s.abs()));
            assert!(peak <= db_to_gain(-12.0) + 0.01, "peak={peak}");
            if index >= 1000 {
                let gr = gain.gain_reduction_db();
                gr_min = gr_min.min(gr);
                gr_max = gr_max.max(gr);
            }
        }
        assert!(gr_max < -8.0, "gr_max={gr_max}");
        assert!(gr_max - gr_min < 1.5, "gr range {}..{}", gr_min, gr_max);
        // Recovery after burst: gradual, full within ~1 s.
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let mut burst = sine_stereo(440.0, 0.9, SAMPLE_RATE as usize / 4);
        gain.process(&mut burst);
        let gr_after = gain.gain_reduction_db();
        assert!(gr_after < -8.0);
        let mut quiet = vec![0.001f32; 4800 * 2];
        gain.process(&mut quiet);
        let gr_100ms = gain.gain_reduction_db();
        assert!(gr_100ms > gr_after + 3.0 && gr_100ms < -2.0, "gr100={gr_100ms}");
        let mut quiet = vec![0.001f32; 48_000 * 2];
        gain.process(&mut quiet);
        assert!(gain.gain_reduction_db() > -0.5);
    }

    #[test]
    fn builtin_gate_defaults() {
        let params = GateParams::default();
        assert_eq!(params.threshold_db, -45.0);
        assert_eq!(params.attack_ms, 2.0);
        assert_eq!(params.hold_ms, 100.0);
        assert_eq!(params.release_ms, 150.0);
        assert_eq!(params.range_db, -60.0);
        assert_eq!(BuiltinKind::from_name("gate"), Some(BuiltinKind::Gate));
        assert_eq!(BuiltinKind::Gate.as_name(), "gate");
    }

    #[test]
    fn builtin_gate_range_minus_inf_is_exact_silence() {
        // Range at the -inf sentinel: closed gate leaks nothing
        // at all (not even db_to_gain(-90)); GR reports the -90
        // sentinel, which the editor displays as -∞.
        let params = GateParams {
            range_db: BUILTIN_MINUS_INF_DB,
            ..Default::default()
        };
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(params));
        let mut buf = sine_stereo(440.0, 0.001, SAMPLE_RATE as usize);
        gate.process(&mut buf);
        assert!(buf.iter().all(|sample| *sample == 0.0));
        assert_eq!(gate.gain_reduction_db(), BUILTIN_MINUS_INF_DB);
        assert_eq!(gate.gate_open(), Some(false));

        // It still opens fully on loud signal, and closing again
        // (hold + release) returns to exact silence.
        let mut loud = sine_stereo(440.0, 0.5, SAMPLE_RATE as usize / 2);
        gate.process(&mut loud);
        assert!(gate.gain_reduction_db() > -0.5);
        let mut quiet = sine_stereo(440.0, 0.0001, SAMPLE_RATE as usize * 2);
        gate.process(&mut quiet);
        let tail = &quiet[quiet.len() - 9600..];
        assert!(tail.iter().all(|sample| *sample == 0.0), "gr={} max={}", gate.gain_reduction_db(), tail.iter().fold(0.0f32, |a, s| a.max(s.abs())));
        assert_eq!(gate.gain_reduction_db(), BUILTIN_MINUS_INF_DB);

        // Below-sentinel values clamp to the sentinel, not past it.
        assert_eq!(
            GateParams { range_db: -999.0, ..Default::default() }
                .sanitized()
                .range_db,
            BUILTIN_MINUS_INF_DB
        );
    }

    #[test]
    fn builtin_gain_defaults_transparent_and_plus_48() {
        assert_eq!(GainParams::default().gain_db, 0.0);
        assert_eq!(BuiltinKind::from_name("gain"), Some(BuiltinKind::Gain));
        assert_eq!(BuiltinKind::Gain.as_name(), "gain");
        assert_eq!(BuiltinParams::default_for(BuiltinKind::Gain).kind(), BuiltinKind::Gain);

        // 0 dB default is transparent.
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(GainParams::default()));
        let input = sine_stereo(440.0, 0.5, 4800);
        let mut buf = input.clone();
        gain.process(&mut buf);
        assert_eq!(buf, input);
        assert_eq!(gain.gain_reduction_db(), 0.0);
        assert_eq!(gain.gate_open(), None);
        assert!(!gain.clip());

        // +48 dB multiplies by 10^(48/20); quiet input stays
        // under the chain-boundary clamp and does not clip.
        let params = GainParams { gain_db: BUILTIN_GAIN_MAX_DB, ..Default::default() };
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let mut buf = vec![0.001f32; 480 * 2];
        gain.process(&mut buf);
        let expected = 0.001 * db_to_gain(48.0);
        assert!(buf.iter().all(|sample| (sample - expected).abs() < 1e-6));
        assert!(!gain.clip());

        // Hot input at +48 dB raises the clip flag.
        let mut buf = vec![0.5f32; 480 * 2];
        gain.process(&mut buf);
        assert!(gain.clip());
    }

    #[test]
    fn builtin_gain_minus_inf_is_exact_silence() {
        // Inserted at -inf: silent from the first frame.
        let params = GainParams { gain_db: BUILTIN_MINUS_INF_DB, ..Default::default() };
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(params));
        let mut buf = sine_stereo(440.0, 0.5, 4800);
        gain.process(&mut buf);
        assert!(buf.iter().all(|sample| *sample == 0.0));

        // Turning down to -inf glides (no zipper step) and
        // settles at exactly 0.
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(GainParams::default()));
        let mut buf = vec![0.5f32; 480 * 2];
        gain.process(&mut buf);
        assert!(gain.set_params(&BuiltinParams::Gain(params)));
        let mut buf = vec![0.5f32; 480 * 2];
        gain.process(&mut buf);
        assert!(buf[0] < 0.5 && buf[0] > 0.49, "first={}", buf[0]);
        let mut buf = vec![0.5f32; SAMPLE_RATE as usize * 2];
        gain.process(&mut buf);
        let tail = &buf[buf.len() - 960..];
        assert!(tail.iter().all(|sample| *sample == 0.0));

        // Out-of-range values clamp to [-inf, +48]; non-finite
        // falls back to transparent 0 dB.
        assert_eq!(GainParams { gain_db: 999.0, ..Default::default() }.sanitized().gain_db, 48.0);
        assert_eq!(
            GainParams { gain_db: -999.0, ..Default::default() }.sanitized().gain_db,
            BUILTIN_MINUS_INF_DB
        );
        assert_eq!(GainParams { gain_db: f32::NAN, ..Default::default() }.sanitized().gain_db, 0.0);
    }

    #[test]
    fn builtin_gate_opens_on_loud_and_floors_quiet_at_range() {
        // Loud sine opens fully: unity gain, GR back to 0.
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(GateParams::default()));
        let input = sine_stereo(440.0, 0.5, SAMPLE_RATE as usize);
        let mut buf = input.clone();
        gate.process(&mut buf);
        let tail = buf.len() - 9600;
        let gain_db = 20.0 * (rms_left(&buf[tail..]) / rms_left(&input[tail..])).log10();
        assert!(gain_db.abs() < 0.5, "open gain={gain_db} dB");
        assert!(gate.gain_reduction_db() > -0.5);
        assert!(!gate.clip());
        // Editor lamp state: gate reports open, other kinds None.
        assert_eq!(gate.gate_open(), Some(true));
        let comp = BuiltinProcessor::new(BuiltinParams::Compressor(CompressorParams::default()));
        assert_eq!(comp.gate_open(), None);

        // Quiet sine below threshold stays at the range floor:
        // -20 dB range attenuates by 20 dB, GR reports -20.
        let params = GateParams { range_db: -20.0, ..Default::default() };
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(params));
        let input = sine_stereo(440.0, 0.001, SAMPLE_RATE as usize);
        let mut buf = input.clone();
        gate.process(&mut buf);
        let gain_db = 20.0 * (rms_left(&buf) / rms_left(&input)).log10();
        assert!((gain_db - (-20.0)).abs() < 1.0, "range gain={gain_db} dB");
        assert!((gate.gain_reduction_db() - (-20.0)).abs() < 1.0);
        assert_eq!(gate.gate_open(), Some(false));

        // Default -60 dB range is effectively silent.
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(GateParams::default()));
        let mut buf = input.clone();
        gate.process(&mut buf);
        let gain_db = 20.0 * (rms_left(&buf) / rms_left(&input)).log10();
        assert!(gain_db < -55.0, "default range gain={gain_db} dB");
        assert!(gate.gain_reduction_db() < -55.0);
    }

    #[test]
    fn builtin_gate_hysteresis_and_hold_prevent_chatter() {
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(GateParams::default()));
        // Open with a loud burst.
        let mut loud = sine_stereo(440.0, 0.5, SAMPLE_RATE as usize / 2);
        gate.process(&mut loud);
        assert!(gate.gain_reduction_db() > -0.5);
        // Hover 2 dB below threshold (inside the 3 dB
        // hysteresis region) far longer than the hold time: the
        // gate must stay open instead of chattering shut.
        let hover_amp = db_to_gain(-47.0);
        let hover = sine_stereo(440.0, hover_amp, SAMPLE_RATE as usize);
        let mut buf = hover.clone();
        gate.process(&mut buf);
        assert!(
            gate.gain_reduction_db() > -1.0,
            "hover GR={}",
            gate.gain_reduction_db()
        );
        let tail = buf.len() - 9600;
        let gain_db = 20.0 * (rms_left(&buf[tail..]) / rms_left(&hover[tail..])).log10();
        assert!(gain_db.abs() < 1.0, "hover gain={gain_db} dB");
        // A brief dip below the close threshold shorter than
        // hold (100 ms) must not close the gate either.
        let mut dip = sine_stereo(440.0, 0.0001, 2400); // 50 ms
        gate.process(&mut dip);
        assert!(gate.gain_reduction_db() > -3.0, "dip GR={}", gate.gain_reduction_db());
        // Sustained quiet well below the close threshold closes
        // to the range floor after hold + release.
        let mut quiet = sine_stereo(440.0, 0.0001, SAMPLE_RATE as usize);
        gate.process(&mut quiet);
        assert!(
            gate.gain_reduction_db() < -50.0,
            "closed GR={}",
            gate.gain_reduction_db()
        );
    }

    #[test]
    fn builtin_gate_detector_is_stereo_linked() {
        // Loud left, quiet right: one shared gain opens both
        // channels, so the quiet right channel passes at unity
        // instead of being gated on its own level.
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(GateParams::default()));
        let frames = SAMPLE_RATE as usize;
        let mut buf = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let phase = 2.0 * std::f32::consts::PI * 440.0 * i as f32 / SAMPLE_RATE as f32;
            buf.push(phase.sin() * 0.5);
            buf.push(phase.sin() * 0.001);
        }
        let input = buf.clone();
        gate.process(&mut buf);
        let tail = buf.len() - 9600;
        let right_rms = |b: &[f32]| {
            let sum: f32 = b.iter().skip(1).step_by(2).map(|s| s * s).sum();
            (sum / (b.len() / 2) as f32).sqrt()
        };
        let gain_db = 20.0 * (right_rms(&buf[tail..]) / right_rms(&input[tail..])).log10();
        assert!(gain_db.abs() < 0.5, "right gain={gain_db} dB");
    }

    #[test]
    fn builtin_bypass_is_transparent() {
        let mut bypass_eq = EqParams::default();
        bypass_eq.sections[0].enabled = true;
        let cases = [
            BuiltinParams::Eq(bypass_eq),
            BuiltinParams::Compressor(CompressorParams::default()),
            BuiltinParams::Gain(GainParams { gain_db: 12.0, limiter_enabled: true, ..Default::default() }),
            BuiltinParams::Gate(GateParams::default()),
        ];
        for params in cases {
            let mut processor = BuiltinProcessor::new(params);
            processor.set_bypassed(true);
            assert!(processor.is_bypassed());
            let original = sine_stereo(440.0, 0.9, 4800);
            let mut buf = original.clone();
            processor.process(&mut buf);
            assert_eq!(buf, original);
            assert_eq!(processor.gain_reduction_db(), 0.0);
            assert!(!processor.clip());
        }
    }

    #[test]
    fn builtin_extreme_settings_stay_finite() {
        let mut eq_params = EqParams::default();
        for section in eq_params.sections.iter_mut() {
            section.enabled = true;
            section.gain_db = 24.0;
            section.q = 18.0;
            section.slope = 24;
        }
        eq_params.sections[0].freq = 20_000.0;
        eq_params.sections[1].freq = 1000.0;
        eq_params.sections[2].freq = 10.0;
        eq_params.output_trim_db = 24.0;
        let cases = [
            BuiltinParams::Eq(eq_params),
            BuiltinParams::Compressor(CompressorParams {
                rms: true,
                threshold_db: -60.0,
                ratio: 20.0,
                knee_db: 24.0,
                attack_ms: 0.01,
                release_ms: 1.0,
                makeup_db: 24.0,
            }),
            BuiltinParams::Gain(GainParams { gain_db: 48.0, limiter_enabled: true, limiter_ceiling_db: 0.0, limiter_threshold_db: -24.0, limiter_attack_ms: 0.01, limiter_release_ms: 1.0 }),
            BuiltinParams::Gate(GateParams {
                threshold_db: 0.0,
                attack_ms: 0.1,
                hold_ms: 2000.0,
                release_ms: 1.0,
                range_db: -90.0,
            }),
            // Non-finite / out-of-range params clamp instead of exploding.
            BuiltinParams::Eq({
                let mut params = EqParams::default();
                params.sections[0].freq = f32::NAN;
                params.sections[1].gain_db = f32::INFINITY;
                params.output_trim_db = f32::INFINITY;
                params
            }),
        ];
        for params in cases {
            let kind = params.kind();
            let mut processor = BuiltinProcessor::new(params);
            // Deterministic full-scale pseudo-noise, then near-silence
            // (denormal territory), then a live param swing.
            let mut buf = Vec::with_capacity(48_000 * 2);
            let mut state = 0x1234_5678u32;
            for _ in 0..48_000 {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let s = (state >> 8) as f32 / (1u32 << 24) as f32 * 3.0 - 1.5;
                buf.push(s);
                buf.push(-s);
            }
            processor.process(&mut buf);
            assert!(buf.iter().all(|s| s.is_finite() && s.abs() <= 1.5), "{kind:?} noise");
            let mut tiny = vec![1e-30f32; 4800 * 2];
            processor.process(&mut tiny);
            assert!(tiny.iter().all(|s| s.is_finite()), "{kind:?} tiny");
            assert!(processor.set_params(&BuiltinParams::default_for(kind)));
            let mut buf = sine_stereo(1000.0, 1.0, 48_000);
            processor.process(&mut buf);
            assert!(buf.iter().all(|s| s.is_finite() && s.abs() <= 1.5), "{kind:?} swing");
            assert!(processor.gain_reduction_db().is_finite());
        }
    }

    #[test]
    fn gate_silence_fast_path_matches_normal_path_state() {
        // Regression: a closed, settled gate whose detector
        // envelope is still at/above the open threshold must
        // OPEN on silent input (normal path), not stay closed
        // via the exact-silence shortcut.
        let params = GateParams::default();
        let mut gate = BuiltinGate::new(params);
        gate.envelope = db_to_gain(params.threshold_db) * 2.0;
        let mut silence = vec![0.0f32; 240 * 2];
        gate.process(&mut silence);
        assert!(silence.iter().all(|sample| *sample == 0.0));
        assert!(gate.open, "residual envelope above threshold opens the gate");
        assert!(gate.gain_db > params.range_db, "attack toward 0 dB, gain={}", gate.gain_db);
        assert!(gate.hold_frames_remaining > 0);

        // Eligible shortcut state (envelope below threshold):
        // one silent block and the same frames one at a time
        // land on the same output and state.
        let make = || {
            let mut gate = BuiltinGate::new(params);
            gate.envelope = db_to_gain(params.threshold_db) * 0.5;
            gate.clip_hold_frames = 100;
            gate
        };
        let mut block_gate = make();
        let mut block = vec![0.0f32; 240 * 2];
        block_gate.process(&mut block);
        let mut frame_gate = make();
        for _ in 0..240 {
            let mut frame = [0.0f32, 0.0];
            frame_gate.process(&mut frame);
            assert_eq!(frame, [0.0, 0.0]);
        }
        assert!(block.iter().all(|sample| *sample == 0.0));
        assert_eq!(block_gate.open, frame_gate.open);
        assert_eq!(block_gate.gain_db, frame_gate.gain_db);
        assert_eq!(block_gate.hold_frames_remaining, frame_gate.hold_frames_remaining);
        assert_eq!(block_gate.clip_hold_frames, frame_gate.clip_hold_frames);
        assert!(
            (block_gate.envelope - frame_gate.envelope).abs() <= frame_gate.envelope * 1e-5,
            "envelope block={} frame={}",
            block_gate.envelope,
            frame_gate.envelope
        );
    }

    #[test]
    fn compressor_silence_fast_path_matches_normal_path_state() {
        // RMS residual above the knee: silent input still
        // produces gain reduction on the normal path; the
        // shortcut must not decay GR straight to zero.
        let params = CompressorParams { rms: true, ..Default::default() };
        let make = || {
            let mut comp = BuiltinCompressor::new(params);
            comp.rms_mean_square = 0.25; // -6 dBFS RMS, above threshold
            comp.gain_reduction_db = -2.0;
            comp
        };
        let mut block_comp = make();
        let mut block = vec![0.0f32; 240 * 2];
        block_comp.process(&mut block);
        assert!(block.iter().all(|sample| *sample == 0.0));
        assert!(
            block_comp.gain_reduction_db < -2.0,
            "GR keeps attacking on residual RMS, gr={}",
            block_comp.gain_reduction_db
        );
        let mut frame_comp = make();
        for _ in 0..240 {
            let mut frame = [0.0f32, 0.0];
            frame_comp.process(&mut frame);
        }
        assert!(
            (block_comp.gain_reduction_db - frame_comp.gain_reduction_db).abs() < 1e-4,
            "gr block={} frame={}",
            block_comp.gain_reduction_db,
            frame_comp.gain_reduction_db
        );
        assert!(
            (block_comp.rms_mean_square - frame_comp.rms_mean_square).abs()
                <= frame_comp.rms_mean_square * 1e-5
        );

        // Below-knee residual: shortcut and per-frame agree.
        let make_quiet = || {
            let mut comp = BuiltinCompressor::new(params);
            comp.rms_mean_square = 1e-8;
            comp.gain_reduction_db = -6.0;
            comp.clip_hold_frames = 50;
            comp
        };
        let mut block_comp = make_quiet();
        let mut block = vec![0.0f32; 240 * 2];
        block_comp.process(&mut block);
        let mut frame_comp = make_quiet();
        for _ in 0..240 {
            let mut frame = [0.0f32, 0.0];
            frame_comp.process(&mut frame);
        }
        assert!((block_comp.gain_reduction_db - frame_comp.gain_reduction_db).abs() < 1e-4);
        assert_eq!(block_comp.clip_hold_frames, frame_comp.clip_hold_frames);
    }

    #[test]
    fn master_final_ceiling_bounds_plus_6db_sum_peak() {
        // Centre-mono identical 0 dBFS on both channels sums to
        // 2.0 (+6.02 dB); stacked strips can exceed that. The
        // post-gate ceiling must bound every sample to -1 dBFS.
        let ceiling = master_final_ceiling();
        assert!((ceiling - 0.891_250_9).abs() < 1e-6, "{ceiling}");
        for input in [2.0f32, -2.0, 1.5, 1.0, 0.95] {
            let mut block = vec![input; 480];
            let pre = apply_master_final_ceiling(&mut block);
            assert_eq!(pre, input.abs());
            let peak = block.iter().fold(0.0f32, |acc, s| acc.max(s.abs()));
            assert!(peak <= ceiling, "input {input} peak {peak} ceiling {ceiling}");
            assert!(peak > MASTER_FINAL_CEILING_KNEE);
        }
        // Below the knee: bit-transparent (no master processing).
        let mut quiet = vec![0.5f32, -0.25, 0.75, -0.75];
        let pre = apply_master_final_ceiling(&mut quiet);
        assert_eq!(pre, 0.75);
        assert_eq!(quiet, vec![0.5, -0.25, 0.75, -0.75]);
        // Non-finite never reaches the encoder.
        let mut hostile = vec![f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.1];
        apply_master_final_ceiling(&mut hostile);
        assert!(hostile.iter().all(|s| s.is_finite() && s.abs() <= ceiling));
    }

    #[test]
    fn share_final_ceiling_bounds_counts_and_stays_transparent() {
        let ceiling = master_final_ceiling();
        let mut block = vec![1.0f32, -1.0, 0.95, 0.5, -0.75, f32::NAN];
        let (pre, over) = apply_share_final_ceiling(&mut block);
        assert_eq!(pre, 1.0);
        assert_eq!(over, 3, "samples over -1 dBFS counted");
        assert!(block.iter().all(|s| s.is_finite() && s.abs() <= ceiling));
        assert!(block[0] > block[2] && block[2] > MASTER_FINAL_CEILING_KNEE, "tanh, no plateau: {block:?}");
        assert_eq!(&block[3..5], &[0.5, -0.75]);
        assert_eq!(block[5], 0.0);
        let mut quiet = vec![0.5f32, -0.5];
        assert_eq!(apply_share_final_ceiling(&mut quiet).1, 0);
        assert_eq!(quiet, vec![0.5, -0.5]);
    }

    #[test]
    fn discord_share_sum_reaches_soft_knee_without_sanitize_plateau() {
        // Round 14 measured case: Master 0.881 + share 0.980
        // sums to 1.861. sanitize() would clamp every sample
        // past 1.5 to one plateau before the knee; the sum
        // helper must keep distinct hot sums distinct, bound
        // them to the ceiling, stay transparent below the
        // knee, and silence non-finite sums.
        let ceiling = master_final_ceiling();
        let mut dst = vec![0.881f32, 0.75, 0.30, f32::NAN, -0.881];
        let src = vec![0.980f32, 0.80, 0.30, 0.5, -0.980];
        let pre = sum_and_apply_master_final_ceiling(&mut dst, &src);
        assert!((pre - 1.861).abs() < 1e-6, "true sum peak, not 1.5: {pre}");
        assert!(dst.iter().all(|s| s.is_finite() && s.abs() <= ceiling));
        assert!(dst[0] > dst[1], "1.861 and 1.55 must not share a plateau: {dst:?}");
        assert!(dst[1] > MASTER_FINAL_CEILING_KNEE);
        assert_eq!(dst[2], 0.60);
        assert_eq!(dst[3], 0.0);
        assert_eq!(dst[4], -dst[0]);
    }

    #[test]
    fn builtin_bypass_drops_signal_state_instead_of_replaying_it() {
        // A bypassed built-in's state must not freeze for the
        // bypass period. Unbypassing
        // minutes later must start from a clean state, like a
        // fresh insert -- not replay the pre-bypass signal.
        // set_bypassed already reset GR/clip/limiter; the EQ
        // filter state, compressor RMS detector and gate
        // envelope/open state were the missing pieces.
        let peak = |buf: &[f32]| buf.iter().fold(0.0f32, |a, s| a.max(s.abs()));

        // EQ: 200 Hz low-pass settled on DC 0.5, bypassed, then
        // unbypassed onto silence. Frozen biquad state emitted
        // a decaying ~0.5 tail of audio that no longer exists.
        let mut params = EqParams::default();
        params.sections[2].enabled = true;
        params.sections[2].freq = 200.0;
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        eq.process(&mut vec![0.5f32; 48_000 * 2]);
        eq.set_bypassed(true);
        // The chain runner keeps processing the 10 ms fade-out on
        // current input, then bypass is exact dry and the state
        // is gone -- not frozen for the bypass period.
        assert!(eq.bypass_fade_active());
        let mut dry = vec![0.25f32; 480 * 2];
        eq.process(&mut dry);
        assert!(!eq.bypass_fade_active());
        let mut settled = vec![0.25f32; 480];
        eq.process(&mut settled);
        assert!(settled.iter().all(|sample| *sample == 0.25), "settled bypass not exact dry");
        eq.set_bypassed(false);
        let mut silence = vec![0.0f32; 480];
        eq.process(&mut silence);
        assert_eq!(peak(&silence), 0.0, "stale EQ tail {}", peak(&silence));

        // Gate: opened by loud signal, bypassed, unbypassed
        // onto a signal far below threshold. The frozen
        // envelope/open state held the gate open (hold +
        // release) for signal the detector never saw.
        let mut gate_params = GateParams::default();
        gate_params.threshold_db = -20.0;
        gate_params.range_db = BUILTIN_MINUS_INF_DB;
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(gate_params));
        gate.process(&mut vec![0.5f32; 48_000]);
        assert_eq!(gate.gate_open(), Some(true));
        gate.set_bypassed(true);
        // The 10 ms fade-out runs on current input, then the
        // state dies; it is never frozen for the bypass period.
        assert!(gate.bypass_fade_active());
        gate.process(&mut vec![0.5f32; 480 * 2]);
        assert!(!gate.bypass_fade_active());
        gate.set_bypassed(false);
        // Fade-in: the dry the user was hearing decays over
        // 10 ms (that is the click-free transition), and what
        // it hands over to is a closed fresh gate -- a stale
        // open envelope would pass the quiet signal settled.
        gate.process(&mut vec![0.001f32; 480 * 2]);
        let mut quiet = vec![0.001f32; 480];
        gate.process(&mut quiet);
        assert_eq!(peak(&quiet), 0.0, "gate held open by stale envelope");
        assert_eq!(gate.gate_open(), Some(false));

        // Compressor (RMS): stale mean-square above the knee
        // ducked the first signal after unbypass even when that
        // signal is below threshold. Clean state = exact
        // passthrough at unity makeup.
        let mut comp_params = CompressorParams::default();
        comp_params.rms = true;
        comp_params.threshold_db = -20.0;
        comp_params.knee_db = 0.0;
        let mut comp = BuiltinProcessor::new(BuiltinParams::Compressor(comp_params));
        comp.process(&mut vec![0.9f32; 48_000]);
        comp.set_bypassed(true);
        comp.process(&mut vec![0.9f32; 480 * 2]);
        comp.set_bypassed(false);
        // Fresh wet is unity here, so even the fade-in frames
        // stay at the input (to float mix rounding): a stale
        // detector would duck them audibly.
        let mut quiet = vec![0.01f32; 480];
        comp.process(&mut quiet);
        assert!(
            quiet.iter().all(|s| (*s - 0.01).abs() < 1e-7),
            "stale RMS ducked: {:?}",
            &quiet[..4]
        );
        assert_eq!(comp.gain_reduction_db(), 0.0);

        // iLIMIT: a limiter ducked hard by loud signal must not
        // keep that gain for the first quiet signal after a
        // bypass round trip.
        let mut limit = BuiltinProcessor::new(BuiltinParams::Gain(GainParams {
            gain_db: 12.0,
            limiter_enabled: true,
            limiter_ceiling_db: -12.0,
            limiter_threshold_db: -12.0,
            limiter_attack_ms: 0.01,
            limiter_release_ms: 1000.0,
        }));
        limit.process(&mut vec![0.5f32; 48_000]);
        assert!(limit.gain_reduction_db() < -10.0);
        limit.set_bypassed(true);
        limit.process(&mut vec![0.5f32; 480 * 2]);
        assert_eq!(limit.gain_reduction_db(), 0.0, "settled bypass keeps GR");
        limit.set_bypassed(false);
        limit.process(&mut vec![0.01f32; 480 * 2]);
        let mut quiet = vec![0.01f32; 480];
        limit.process(&mut quiet);
        let expected = 0.01 * db_to_gain(12.0);
        assert!(
            quiet.iter().all(|s| (*s - expected).abs() < 1e-6),
            "stale limiter ducked: {:?} vs {expected}",
            &quiet[..4]
        );
    }

    #[test]
    fn eq_bypass_and_mid_fade_reswitch_are_continuous() {
        // Measured before the unified fade (100 Hz sine 0.5,
        // normal step 0.0065/sample): single structural switch
        // 0.0065 (already click-free), bypass 0.357, unbypass
        // 0.072, second switch one 5 ms block into a fade 0.136.
        // After: all <= 0.0072. Bound at 0.01 keeps margin while
        // failing on any dropped-blend or instant switch.
        let sine = |start: usize, n: usize| -> Vec<f32> {
            (0..n)
                .flat_map(|i| {
                    let sample = (2.0 * std::f32::consts::PI * 100.0 * (start + i) as f32
                        / SAMPLE_RATE as f32)
                        .sin()
                        * 0.5;
                    [sample, sample]
                })
                .collect()
        };
        let max_step = |eq: &mut BuiltinProcessor, buf: &mut Vec<f32>, prev: &mut f32| {
            eq.process(buf);
            let mut step = 0.0f32;
            for frame in buf.chunks_exact(2) {
                step = step.max((frame[0] - *prev).abs());
                *prev = frame[0];
            }
            step
        };
        let mut params = EqParams::default();
        params.sections[1].enabled = false;
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let mut prev = 0.0f32;
        let mut at = 0usize;
        let run = |eq: &mut BuiltinProcessor, prev: &mut f32, at: &mut usize, n: usize| {
            let mut buf = sine(*at, n);
            *at += n;
            max_step(eq, &mut buf, prev)
        };
        run(&mut eq, &mut prev, &mut at, 4812);
        params.sections[2].enabled = true;
        params.sections[2].filter_type = EQ_TYPE_LOW_PASS;
        params.sections[2].freq = 200.0;
        eq.set_params(&BuiltinParams::Eq(params));
        assert!(run(&mut eq, &mut prev, &mut at, 4800) < 0.01, "enable");
        eq.set_bypassed(true);
        assert!(run(&mut eq, &mut prev, &mut at, 2400) < 0.01, "bypass");
        eq.set_bypassed(false);
        assert!(run(&mut eq, &mut prev, &mut at, 4800) < 0.01, "unbypass");
        // Re-switch every block (240 frames = half a fade) for
        // 20 rounds: blend capture, source cap and pruning must
        // stay continuous and bounded, never accumulate a seam.
        for round in 0..20 {
            params.sections[2].enabled = round % 2 == 0;
            params.sections[2].filter_type =
                if round % 4 < 2 { EQ_TYPE_LOW_PASS } else { EQ_TYPE_HIGH_PASS };
            params.sections[2].freq = if round % 4 < 2 { 50.0 } else { 2000.0 };
            eq.set_params(&BuiltinParams::Eq(params));
            if round == 10 {
                eq.set_bypassed(true);
            }
            if round == 11 {
                eq.set_bypassed(false);
            }
            let step = run(&mut eq, &mut prev, &mut at, 240);
            assert!(step < 0.015, "round {round} step {step}");
            if let BuiltinProcessor::Eq(inner) = &eq {
                assert!(inner.fade_sources.len() <= 6);
            }
        }
        // Load-time bypass snaps: no fade of an unheard chain
        // into the first frames.
        let mut fresh = BuiltinProcessor::new(BuiltinParams::Eq(params));
        fresh.set_bypassed(true);
        assert!(!fresh.bypass_fade_active());
        let mut dry = vec![0.3f32; 480];
        fresh.process(&mut dry);
        assert!(dry.iter().all(|sample| *sample == 0.3));
        assert_eq!(fresh.latency_samples(), 0);
    }

    #[test]
    fn eq_inaudible_section_changes_and_low_cutoff_smoothing() {
        // Retyping a disabled section is sample-exact silence of
        // a change: it used to reset the whole chain and dip an
        // active 50 Hz low-pass by 0.068 on a 0.5 sine.
        let mut params = EqParams::default();
        params.sections[1].enabled = false;
        params.sections[2].enabled = true;
        params.sections[2].filter_type = EQ_TYPE_LOW_PASS;
        params.sections[2].freq = 50.0;
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let mut reference = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let input = sine_stereo(40.0, 0.5, 48_000);
        let (mut a, mut b) = (input.clone(), input.clone());
        eq.process(&mut a);
        reference.process(&mut b);
        params.sections[0].filter_type = EQ_TYPE_PEAKING;
        params.sections[0].slope = 24;
        eq.set_params(&BuiltinParams::Eq(params));
        let (mut a, mut b) = (input.clone(), input);
        eq.process(&mut a);
        reference.process(&mut b);
        assert_eq!(a, b, "disabled-section change must be exact");

        // f32 smoothing stall: 20 kHz -> 20 Hz low-pass froze
        // a1 1.4e-5 short of target, DC 0.5 settling at 0.2467
        // (-6.1 dB) forever. It must land on the exact target
        // coefficients and the fresh-insert steady state.
        let mut params = EqParams::default();
        params.sections[1].enabled = false;
        params.sections[2].enabled = true;
        params.sections[2].filter_type = EQ_TYPE_LOW_PASS;
        params.sections[2].freq = 20_000.0;
        let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
        eq.process(&mut vec![0.5f32; 96_000]);
        params.sections[2].freq = 20.0;
        eq.set_params(&BuiltinParams::Eq(params));
        let mut buf = vec![0.5f32; 96_000];
        eq.process(&mut buf);
        let mut fresh = BuiltinProcessor::new(BuiltinParams::Eq(params));
        let mut fresh_buf = vec![0.5f32; 192_000];
        fresh.process(&mut fresh_buf);
        assert!(
            (buf[buf.len() - 2] - fresh_buf[fresh_buf.len() - 2]).abs() < 0.002,
            "settled {} vs fresh {}",
            buf[buf.len() - 2],
            fresh_buf[fresh_buf.len() - 2]
        );
        if let BuiltinProcessor::Eq(inner) = &eq {
            assert_eq!(inner.chain.sections[4].coeffs, inner.chain.sections[4].target);
        } else {
            unreachable!()
        }

        // Track-away reset: no frozen tail, params kept.
        eq.reset_signal_state();
        let mut silence = vec![0.0f32; 480];
        eq.process(&mut silence);
        assert!(silence.iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn encode_pcm_frame_body_always_matches_header() {
        // Partial trailing frame dropped, not read as next magic.
        let mut out = Vec::new();
        encode_pcm_frame(1, 2, 7, 3, &[0.5, -0.5, 0.25], &mut out);
        assert_eq!(&out[..4], b"FXP2");
        assert_eq!(u16::from_le_bytes([out[6], out[7]]), 1);
        assert_eq!(out.len(), 16 + 2 * 4);
        // channels=0: well-formed empty frame, no orphan samples.
        let mut out = Vec::new();
        encode_pcm_frame(1, 0, 7, 3, &[0.5, -0.5], &mut out);
        assert_eq!(out.len(), 16);
        assert_eq!(u16::from_le_bytes([out[6], out[7]]), 0);
        // Over-long block capped at the u16 frame count instead
        // of wrapping the header and desyncing every bus.
        let mut out = Vec::new();
        encode_pcm_frame(1, 2, 7, 3, &vec![0.1f32; 70_000 * 2], &mut out);
        assert_eq!(u16::from_le_bytes([out[6], out[7]]), u16::MAX);
        assert_eq!(out.len(), 16 + u16::MAX as usize * 2 * 4);
        // The real caller shape is unchanged: 240 stereo frames.
        let mut out = Vec::new();
        encode_pcm_frame(2, 2, 9, 4, &vec![0.1f32; BLOCK_FRAMES * 2], &mut out);
        assert_eq!(u16::from_le_bytes([out[6], out[7]]) as usize, BLOCK_FRAMES);
        assert_eq!(out.len(), 16 + BLOCK_FRAMES * 2 * 4);
    }
    #[test]
    fn dynamics_bypass_transitions_are_continuous() {
        // Measured before BypassMix (100 Hz sine 0.5 toggled at
        // a peak, normal step 0.0065/sample): iCOMP bypass
        // 0.4568 / unbypass 0.0249 (its own attack softened
        // that side), closed iGATE 0.5000 / 0.5000, iLIMIT
        // 0.2488 / 0.1896, -24 dB gain 0.4685 / 0.4684, every
        // 5 ms re-toggle as bad. After: all <= 0.0066, the
        // signal's own slope. Bound at 0.01 keeps margin while
        // failing on any instant switch or dropped fade.
        let sine = |start: usize, n: usize| -> Vec<f32> {
            (0..n)
                .flat_map(|i| {
                    let sample = (2.0 * std::f32::consts::PI * 100.0 * (start + i) as f32
                        / SAMPLE_RATE as f32)
                        .sin()
                        * 0.5;
                    [sample, sample]
                })
                .collect()
        };
        let mut comp = CompressorParams::default();
        comp.threshold_db = -30.0;
        comp.ratio = 10.0;
        comp.attack_ms = 1.0;
        let mut closed_gate = GateParams::default();
        closed_gate.threshold_db = -3.0;
        closed_gate.range_db = BUILTIN_MINUS_INF_DB;
        let cases: [(&str, BuiltinParams); 4] = [
            ("comp", BuiltinParams::Compressor(comp)),
            ("gate-closed", BuiltinParams::Gate(closed_gate)),
            (
                "ilimit",
                BuiltinParams::Gain(GainParams {
                    gain_db: 12.0,
                    limiter_enabled: true,
                    limiter_ceiling_db: -12.0,
                    limiter_threshold_db: -12.0,
                    limiter_attack_ms: 0.01,
                    limiter_release_ms: 100.0,
                }),
            ),
            ("gain-24", BuiltinParams::Gain(GainParams { gain_db: -24.0, ..Default::default() })),
        ];
        for (name, params) in cases {
            let mut processor = BuiltinProcessor::new(params);
            let mut prev = 0.0f32;
            let mut at = 0usize;
            let run = |processor: &mut BuiltinProcessor,
                       prev: &mut f32,
                       at: &mut usize,
                       n: usize| {
                let mut buf = sine(*at, n);
                *at += n;
                processor.process(&mut buf);
                let mut step = 0.0f32;
                for frame in buf.chunks_exact(2) {
                    step = step.max((frame[0] - *prev).abs());
                    *prev = frame[0];
                }
                step
            };
            // Settle to a sine peak (480-frame period, peak at
            // 120), the worst toggle phase.
            run(&mut processor, &mut prev, &mut at, 48_000 + 120);
            processor.set_bypassed(true);
            let step = run(&mut processor, &mut prev, &mut at, 2400);
            assert!(step < 0.01, "{name} bypass step {step}");
            assert!(!processor.bypass_fade_active(), "{name} fade never settled");
            // Settled bypass is bit-exact dry, GR and clip gone.
            let input = sine(at, 240);
            let mut buf = input.clone();
            processor.process(&mut buf);
            assert_eq!(buf, input, "{name} settled bypass not exact dry");
            at += 240;
            prev = buf[buf.len() - 2];
            assert_eq!(processor.gain_reduction_db(), 0.0, "{name} settled GR");
            assert!(!processor.clip(), "{name} settled clip");
            // Back to a peak, then unbypass.
            run(&mut processor, &mut prev, &mut at, 240);
            processor.set_bypassed(false);
            let step = run(&mut processor, &mut prev, &mut at, 2400);
            assert!(step < 0.01, "{name} unbypass step {step}");
            // Re-toggle every production block (half a fade):
            // direction reversals at any progress stay continuous.
            for round in 0..20 {
                processor.set_bypassed(round % 2 == 0);
                let step = run(&mut processor, &mut prev, &mut at, 240);
                assert!(step < 0.01, "{name} re-toggle {round} step {step}");
            }
            assert_eq!(processor.latency_samples(), 0);
        }

        // Hot Bus sum above the sanitize clamp: the dry side is
        // raw, so the fade lands exactly on settled bypass
        // instead of stepping 0.5 at the seam (instant switch
        // measured 1.9054; fade measured 0.0060/frame).
        let mut processor = BuiltinProcessor::new(BuiltinParams::Gain(GainParams {
            gain_db: -24.0,
            ..Default::default()
        }));
        let mut buf = vec![2.0f32; 4800];
        processor.process(&mut buf);
        let mut prev = *buf.last().unwrap();
        processor.set_bypassed(true);
        let mut worst = 0.0f32;
        for _ in 0..10 {
            let mut block = vec![2.0f32; 480];
            processor.process(&mut block);
            for frame in block.chunks_exact(2) {
                worst = worst.max((frame[0] - prev).abs());
                prev = frame[0];
            }
        }
        assert!(worst < 0.01, "hot bypass step {worst}");
        assert_eq!(prev, 2.0, "hot settled bypass not raw dry");

        // A fade is time-based: silent blocks spend it (the
        // exact-silence shortcuts must not stall a half-wet
        // gate until signal returns) and drop the state.
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(closed_gate));
        gate.process(&mut vec![0.5f32; 4800]);
        gate.set_bypassed(true);
        gate.process(&mut vec![0.0f32; 480 * 2]);
        assert!(!gate.bypass_fade_active(), "silence stalled the fade");
        let mut dry = vec![0.5f32; 480];
        gate.process(&mut dry);
        assert!(dry.iter().all(|s| *s == 0.5));

        // Load-time bypass snaps (no unheard chain in the first
        // 10 ms), but a slot that has since run dry blocks
        // fades on the user's first unbypass.
        let mut fresh = BuiltinProcessor::new(BuiltinParams::Gate(closed_gate));
        fresh.set_bypassed(true);
        assert!(!fresh.bypass_fade_active());
        let mut dry = vec![0.5f32; 480];
        fresh.process(&mut dry);
        assert!(dry.iter().all(|s| *s == 0.5));
        fresh.set_bypassed(false);
        let mut first = vec![0.5f32; 480];
        fresh.process(&mut first);
        assert!(first[0] > 0.49, "unbypass snapped shut: {}", first[0]);
        let mut rest = vec![0.5f32; 960];
        fresh.process(&mut rest);
        assert!(rest[480..].iter().all(|s| *s == 0.0), "closed gate not settled");

        // Mid-fade reversal drops nothing: the detector ran on
        // current input throughout, so an open gate toggled off
        // for half a fade and back is still open.
        let mut open_params = GateParams::default();
        open_params.threshold_db = -20.0;
        open_params.range_db = BUILTIN_MINUS_INF_DB;
        let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(open_params));
        gate.process(&mut vec![0.5f32; 48_000]);
        gate.set_bypassed(true);
        gate.process(&mut vec![0.5f32; 240 * 2]);
        gate.set_bypassed(false);
        assert_eq!(gate.gate_open(), Some(true), "reversal dropped live state");

        // Parameters changed while bypassed are the fresh
        // insert's settings, not a smoothing ramp from the old
        // ones: -24 dB bypassed, knob to 0 dB, unbypass is
        // unity once the fade settles.
        let mut gain = BuiltinProcessor::new(BuiltinParams::Gain(GainParams {
            gain_db: -24.0,
            ..Default::default()
        }));
        gain.process(&mut vec![0.5f32; 4800]);
        gain.set_bypassed(true);
        gain.process(&mut vec![0.5f32; 480 * 2]);
        gain.set_params(&BuiltinParams::Gain(GainParams::default()));
        gain.set_bypassed(false);
        gain.process(&mut vec![0.5f32; 480 * 2]);
        let mut settled = vec![0.5f32; 480];
        gain.process(&mut settled);
        assert!(settled.iter().all(|s| *s == 0.5), "stale gain ramp: {:?}", &settled[..4]);
    }

    #[test]
    fn compensation_delay_retargets_are_continuous_and_sample_exact() {
        // Measured before the tap crossfade (100 Hz sine 0.5,
        // own slope 0.0065/sample, retargeted at a peak):
        // 0 -> 240 and 240 -> 0 stepped 1.0000, 128 -> 256
        // 0.4381, 0 -> 48 0.0917. After: every case <= 0.0066,
        // the signal's own slope. The 0.01 bound keeps margin
        // while failing on any pointer jump or dropped fade.
        let sine = |start: usize, n: usize| -> Vec<f32> {
            (0..n)
                .flat_map(|i| {
                    let v = (2.0 * std::f32::consts::PI * 100.0 * (start + i) as f32
                        / SAMPLE_RATE as f32)
                        .sin()
                        * 0.5;
                    [v, v]
                })
                .collect()
        };
        let worst = |buf: &[f32], prev: f32| {
            let mut worst = 0.0f32;
            let mut prev = prev;
            for frame in buf.chunks_exact(2) {
                worst = worst.max((frame[0] - prev).abs());
                prev = frame[0];
            }
            (worst, prev)
        };
        for (from, to) in [
            (0usize, 240usize),
            (240, 0),
            (0, 5_040),
            (5_040, 0),
            (128, 256),
            (256, 128),
            (0, 48),
            (0, 1),
            (0, 96_000),
            (96_000, 0),
        ] {
            let mut delay = DelayLine::new(MAX_COMPENSATION_FRAMES);
            delay.set_delay_frames(from);
            // Enough history for the 2 s tap, ending on a peak.
            let mut buf = sine(0, 96_000 + 48_121);
            delay.process(&mut buf);
            let prev = buf[buf.len() - 2];
            delay.set_delay_frames(to);
            let mut buf = sine(96_000 + 48_121, 9_600);
            let input = buf.clone();
            delay.process(&mut buf);
            let step = worst(&buf, prev).0;
            assert!(step < 0.01, "delay {from} -> {to} step {step}");
            assert_eq!(delay.fade_source_count, 0, "fade never settled");
            // Settled is the unfaded line, bit for bit: a
            // reference that ran the same audio at `to` all
            // along agrees on the whole settled tail.
            let mut reference = DelayLine::new(MAX_COMPENSATION_FRAMES);
            reference.set_delay_frames(to);
            reference.process(&mut sine(0, 96_000 + 48_121));
            let mut expect = input;
            reference.process(&mut expect);
            assert_eq!(buf[479 * 2..], expect[479 * 2..], "delay {from} -> {to} not exact");
        }

        // A retarget every production block -- a user-offset
        // slider drag, and a plug-in latency flapping between
        // two values -- captures the sounding blend each time.
        for drag in [true, false] {
            let mut delay = DelayLine::new(MAX_COMPENSATION_FRAMES);
            let mut at = 0usize;
            let mut buf = sine(at, 48_121);
            at += 48_121;
            delay.process(&mut buf);
            let mut prev = buf[buf.len() - 2];
            for block in 0..60usize {
                delay.set_delay_frames(if drag {
                    block * 137
                } else if block % 2 == 0 {
                    240
                } else {
                    0
                });
                assert!(delay.fade_source_count <= DELAY_FADE_SOURCES);
                let mut buf = sine(at, 240);
                at += 240;
                delay.process(&mut buf);
                let (step, last) = worst(&buf, prev);
                prev = last;
                assert!(step < 0.012, "drag={drag} block {block} step {step}");
            }
        }

        // Same value every block (the steady state in main) is
        // no fade at all, and a fade is spent by silence.
        let mut delay = DelayLine::new(MAX_COMPENSATION_FRAMES);
        delay.process(&mut sine(0, 4_800));
        delay.set_delay_frames(0);
        assert_eq!(delay.fade_source_count, 0);
        delay.set_delay_frames(240);
        delay.process(&mut vec![0.0f32; 480 * 2]);
        assert_eq!(delay.fade_source_count, 0, "silence stalled the fade");

        // Fail-closed: the line sits after the chain, so a
        // chain silent for longer than any tap in play stays
        // silent through every retarget -- the fade blends
        // post-chain taps, never pre-chain dry.
        delay.process(&mut vec![0.0f32; 9_600 * 2]);
        for to in [0usize, 480, 4_800, 0] {
            delay.set_delay_frames(to);
            let mut buf = vec![0.0f32; 2_400 * 2];
            delay.process(&mut buf);
            assert!(buf.iter().all(|sample| *sample == 0.0), "dry leak to {to}");
        }

        // A fresh line snaps (returning source: silent, right
        // delay, no unheard fade), hot audio settles raw, and
        // a non-finite sample cannot spread through a blend.
        let mut delay = DelayLine::new(MAX_COMPENSATION_FRAMES);
        delay.set_delay_frames(480);
        assert_eq!(delay.fade_source_count, 0);
        let mut buf = vec![2.0f32; 4_800 * 2];
        delay.process(&mut buf);
        assert!(buf[..480 * 2].iter().all(|sample| *sample == 0.0));
        assert!(buf[480 * 2..].iter().all(|sample| *sample == 2.0));
        delay.set_delay_frames(0);
        let mut buf = vec![2.0f32; 960 * 2];
        buf[100] = f32::NAN;
        buf[101] = f32::INFINITY;
        delay.process(&mut buf);
        assert!(buf[..480 * 2].iter().all(|sample| sample.is_finite()));
        assert!(buf[480 * 2..].iter().all(|sample| *sample == 2.0));
    }

    #[test]
    fn eq_hot_seam_limiter_enable_and_gate_range_are_continuous() {
        let sine = |start: usize, n: usize| -> Vec<f32> {
            (0..n)
                .flat_map(|i| {
                    let v = (2.0 * std::f32::consts::PI * 100.0 * (start + i) as f32
                        / SAMPLE_RATE as f32)
                        .sin()
                        * 0.5;
                    [v, v]
                })
                .collect()
        };
        let worst = |buf: &[f32], prev: f32| {
            let mut worst = 0.0f32;
            let mut prev = prev;
            for frame in buf.chunks_exact(2) {
                worst = worst.max((frame[0] - prev).abs());
                prev = frame[0];
            }
            (worst, prev)
        };

        // EQ hot Bus sum: settled wet keeps the 1.5 chain
        // boundary, settled bypass is raw 2.0, and neither
        // seam steps (measured 0.5000 both ways before the
        // raw dry chain, 0.0016 after). An active section and
        // the default EQ behave the same.
        let mut active = EqParams::default();
        active.sections[1].gain_db = 12.0;
        for params in [EqParams::default(), active] {
            let mut eq = BuiltinProcessor::new(BuiltinParams::Eq(params));
            let mut buf = vec![2.0f32; 4_800 * 2];
            eq.process(&mut buf);
            assert_eq!(buf[buf.len() - 2], 1.5, "settled wet boundary moved");
            let mut prev = 1.5f32;
            for bypassed in [true, false, true] {
                eq.set_bypassed(bypassed);
                let mut step = 0.0f32;
                for _ in 0..10 {
                    let mut block = vec![2.0f32; 480];
                    eq.process(&mut block);
                    let (worst_step, last) = worst(&block, prev);
                    step = step.max(worst_step);
                    prev = last;
                }
                assert!(step < 0.01, "eq hot bypass={bypassed} step {step}");
                assert_eq!(prev, if bypassed { 2.0 } else { 1.5 });
            }
        }

        // Limiter enable / disable (+12 dB into a -12 dB cap,
        // toggled at a peak): 1.0323 / 1.2488 before, after
        // 0.0225 / 0.0262 -- the +12 dB signal's own slope is
        // 0.0261, so 0.03 bounds the transition, not the audio.
        let on = GainParams {
            gain_db: 12.0,
            limiter_enabled: true,
            limiter_ceiling_db: -12.0,
            limiter_threshold_db: -12.0,
            limiter_attack_ms: 0.01,
            limiter_release_ms: 100.0,
        };
        let mut gain =
            BuiltinProcessor::new(BuiltinParams::Gain(GainParams { limiter_enabled: false, ..on }));
        let mut at = 0usize;
        let mut buf = sine(at, 48_121);
        at += 48_121;
        gain.process(&mut buf);
        let mut prev = buf[buf.len() - 2];
        for round in 0..8 {
            let enabled = round % 2 == 0;
            gain.set_params(&BuiltinParams::Gain(GainParams { limiter_enabled: enabled, ..on }));
            // Two blocks a round: reversals land mid-fade too.
            for _ in 0..2 {
                let mut buf = sine(at, 240);
                at += 240;
                gain.process(&mut buf);
                let (step, last) = worst(&buf, prev);
                prev = last;
                assert!(step < 0.03, "limiter round {round} step {step}");
            }
        }
        // Settled enabled still holds the cap exactly, settled
        // disabled reports no GR and passes the gain stage.
        gain.set_params(&BuiltinParams::Gain(on));
        let mut buf = sine(at, 48_000);
        at += 48_000;
        gain.process(&mut buf);
        let peak = buf[buf.len() - 4_800..].iter().fold(0.0f32, |a, s| a.max(s.abs()));
        // the 0.01 ms attack's own per-frame overshoot on a rising sine
        assert!(peak <= db_to_gain(-12.0) + 0.001, "settled cap {peak}");
        assert!(gain.gain_reduction_db() < -10.0);
        gain.set_params(&BuiltinParams::Gain(GainParams { limiter_enabled: false, ..on }));
        let mut buf = sine(at, 4_800);
        gain.process(&mut buf);
        assert_eq!(gain.gain_reduction_db(), 0.0);
        assert!(buf[buf.len() - 4_800..].iter().any(|s| s.abs() > 1.4), "still limiting");
        // Silence spends the enable fade instead of stalling it.
        gain.set_params(&BuiltinParams::Gain(on));
        gain.process(&mut vec![0.0f32; 480 * 2]);
        let mut buf = vec![0.5f32; 4_800 * 2];
        gain.process(&mut buf);
        assert!(buf[buf.len() - 200..].iter().all(|s| s.abs() <= db_to_gain(-12.0) + 1e-4));

        // Gate range: raising a closed floor follows the user's
        // attack (0.2506 / 0.4995 instant before, <= 0.0066 at
        // the 2 ms default after), lowering their release, and
        // the settled floor is exact either way.
        for (from, to) in [(-90.0f32, -6.0f32), (-60.0, 0.0), (-6.0, -90.0)] {
            let mut params = GateParams::default();
            params.threshold_db = -3.0;
            params.range_db = from;
            let mut gate = BuiltinProcessor::new(BuiltinParams::Gate(params));
            let mut buf = sine(0, 48_121);
            gate.process(&mut buf);
            let prev = buf[buf.len() - 2];
            params.range_db = to;
            gate.set_params(&BuiltinParams::Gate(params));
            // 3 s: the 150 ms release needs it to snap to -inf.
            let mut buf = sine(48_121, 48_000 * 3);
            gate.process(&mut buf);
            let step = worst(&buf, prev).0;
            assert!(step < 0.01, "gate range {from} -> {to} step {step}");
            assert_eq!(gate.gain_reduction_db(), to, "settled floor");
            if to <= BUILTIN_MINUS_INF_DB {
                assert!(buf[buf.len() - 4_800..].iter().all(|s| *s == 0.0));
            }
        }
    }
}
