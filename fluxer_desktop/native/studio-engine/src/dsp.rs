// SPDX-License-Identifier: AGPL-3.0-or-later
//! Pure DSP: gate (matching TS GateProcessor semantics), mixer strip,
//! resampler to 48 kHz, silence detection, latency delay, PCM framing.
//! No allocation-heavy work beyond caller-provided buffers where practical.

pub const SAMPLE_RATE: u32 = 48_000;
pub const BLOCK_FRAMES: usize = 480; // 10 ms at 48 kHz

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GateParams {
    pub enabled: bool,
    pub bypassed: bool,
    pub threshold_db: f32,
    pub attack_ms: f32,
    pub hold_ms: f32,
    pub release_ms: f32,
    pub dry_wet: f32,
}

impl Default for GateParams {
    fn default() -> Self {
        Self {
            enabled: true,
            bypassed: false,
            threshold_db: -45.0,
            attack_ms: 2.0,
            hold_ms: 100.0,
            release_ms: 150.0,
            dry_wet: 1.0,
        }
    }
}

/// Built-in processors are the preamp (input gain) and this gate only.
/// The gate sits on each input/bus strip after the fader and before
/// post-fader sends and the output preamp, so its threshold references
/// the post-fader level before the output preamp. Post-fader sends
/// carry the gated signal; pre-fader sends stay ungated (monitoring).
/// Master has no gate and no input preamp, only an output preamp.
/// Semantics mirror fluxer_desktop/src/studio/VoiceFx.ts GateProcessor.
#[derive(Default)]
pub struct Gate {
    envelope: f32,
    hold_frames_remaining: usize,
    gain: f32,
}

impl Gate {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn process(&mut self, params: &GateParams, interleaved_stereo: &mut [f32]) {
        if params.bypassed || !params.enabled {
            return;
        }
        let sr = SAMPLE_RATE as f32;
        let threshold = 10f32.powf(params.threshold_db / 20.0);
        let attack_coeff = 1.0 - (-1.0f32 / ((params.attack_ms / 1000.0) * sr).max(1.0)).exp();
        let release_coeff = 1.0 - (-1.0f32 / ((params.release_ms / 1000.0) * sr).max(1.0)).exp();
        let hold_frames = ((params.hold_ms / 1000.0) * sr).round() as usize;
        let dry_wet = params.dry_wet.clamp(0.0, 1.0);

        for frame in interleaved_stereo.chunks_exact_mut(2) {
            let (left, right) = (frame[0], frame[1]);
            let level = left.abs().max(right.abs());
            self.envelope = level.max(self.envelope * 0.9995);
            if self.envelope >= threshold {
                self.hold_frames_remaining = hold_frames;
            }
            let target = if self.hold_frames_remaining > 0 { 1.0 } else { 0.0 };
            if self.hold_frames_remaining > 0 {
                self.hold_frames_remaining -= 1;
            }
            let coeff = if target > self.gain { attack_coeff } else { release_coeff };
            self.gain += (target - self.gain) * coeff;
            let scale = 1.0 - dry_wet + dry_wet * self.gain;
            frame[0] = sanitize(left * scale);
            frame[1] = sanitize(right * scale);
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

/// Constant-power pan gains, matching Mixer.ts panGains intent.
pub fn pan_gains(pan: f32) -> (f32, f32) {
    let pan = pan.clamp(-1.0, 1.0);
    let angle = (pan + 1.0) * std::f32::consts::FRAC_PI_4;
    (angle.cos(), angle.sin())
}

#[derive(Clone, Copy, Debug)]
pub struct Strip {
    pub gain_db: f32,
    pub pan: f32,
    pub muted: bool,
    pub solo: bool,
    /// Built-in preamp: linear input gain in percent (0-200, unity 100).
    /// Applied at the input, before inserts; always present and
    /// independent of the VST3 chain.
    pub preamp_percent: f32,
    /// Per-strip gate enable. The gate sits after the fader, before
    /// post-fader sends and the output preamp (post-fader threshold,
    /// before the output preamp).
    pub gate_enabled: bool,
    /// Built-in output preamp percent 0-200: final main-output trim
    /// after the gate/post sends; send levels are unchanged.
    pub output_preamp_percent: f32,
}

impl Default for Strip {
    fn default() -> Self {
        Self { gain_db: 0.0, pan: 0.0, muted: false, solo: false, preamp_percent: 100.0, gate_enabled: false, output_preamp_percent: 100.0 }
    }
}

/// Apply the built-in preamp gain (percent/100) in place.
/// Signal order: input -> input preamp -> inserts -> pre sends
/// (ungated) -> mute -> fader -> gate -> post sends (gated) ->
/// output preamp -> output.
pub fn apply_preamp(block: &mut [f32], preamp_percent: f32) {
    let percent = if preamp_percent.is_finite() { preamp_percent.clamp(0.0, 200.0) } else { 100.0 };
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
    if strip.muted || (any_solo && !strip.solo) {
        return;
    }
    let gain = db_to_gain(strip.gain_db);
    let (pl, pr) = pan_gains(strip.pan);
    for (i, frame) in input.chunks_exact(2).enumerate() {
        if i * 2 + 1 >= out.len() {
            break;
        }
        out[i * 2] += sanitize(frame[0]) * gain * pl;
        out[i * 2 + 1] += sanitize(frame[1]) * gain * pr;
    }
}

pub fn peak_db(interleaved: &[f32]) -> f32 {
    let peak = interleaved.iter().fold(0.0f32, |acc, s| acc.max(s.abs()));
    if peak > 0.0 {
        20.0 * peak.log10()
    } else {
        -120.0
    }
}

/// Windowed-sinc resampler to 48 kHz stereo with rate-change following.
/// Stateful across blocks; call `set_input_rate` when the device format
/// changes — history is kept, phase is preserved, no click/reset crash.
pub struct Resampler {
    input_rate: u32,
    history: Vec<[f32; 2]>, // recent input frames
    phase: f64,             // fractional read position within history stream
    consumed: u64,          // total input frames appended
    emitted_base: u64,      // input-frame index of history[0]
}

const SINC_RADIUS: usize = 16;

impl Resampler {
    pub fn new(input_rate: u32) -> Self {
        Self {
            input_rate: input_rate.max(1),
            history: Vec::with_capacity(8192),
            phase: 0.0,
            consumed: 0,
            emitted_base: 0,
        }
    }

    pub fn set_input_rate(&mut self, input_rate: u32) {
        // Follow device rate changes without dropping state.
        self.input_rate = input_rate.max(1);
    }

    pub fn input_rate(&self) -> u32 {
        self.input_rate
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
                frame.get(pair_start + 1).copied().unwrap_or(left)
            };
            self.history.push([sanitize(left), sanitize(right)]);
            self.consumed += 1;
        }
        if self.input_rate == SAMPLE_RATE {
            // Fast path: still go through history so rate switches are seamless.
            let available = self.history.len();
            for frame in self.history.drain(..available) {
                out.push(frame[0]);
                out.push(frame[1]);
            }
            self.emitted_base = self.consumed;
            self.phase = 0.0;
            return;
        }
        let step = self.input_rate as f64 / SAMPLE_RATE as f64;
        // Need SINC_RADIUS frames of lookahead.
        while self.phase + SINC_RADIUS as f64 + 1.0 < self.history.len() as f64 {
            let center = self.phase;
            let base = center.floor() as i64;
            let mut acc = [0.0f64; 2];
            let mut weight_sum = 0.0f64;
            // Cutoff for downsampling to avoid aliasing.
            let cutoff = (SAMPLE_RATE as f64 / self.input_rate as f64).min(1.0);
            for k in -(SINC_RADIUS as i64)..=(SINC_RADIUS as i64) {
                let idx = base + k;
                if idx < 0 || idx as usize >= self.history.len() {
                    continue;
                }
                let x = center - idx as f64;
                let sinc = if x.abs() < 1e-9 {
                    cutoff
                } else {
                    (std::f64::consts::PI * cutoff * x).sin() / (std::f64::consts::PI * x)
                };
                // Blackman window.
                let t = (k as f64 / SINC_RADIUS as f64 + 1.0) / 2.0;
                let window = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * t).cos()
                    + 0.08 * (4.0 * std::f64::consts::PI * t).cos();
                let w = sinc * window;
                let frame = self.history[idx as usize];
                acc[0] += frame[0] as f64 * w;
                acc[1] += frame[1] as f64 * w;
                weight_sum += w;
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

/// Silence detector for the ASIO blind-spot warning (AudioPolicy.ts parity).
pub struct SilenceDetector {
    threshold_db: f32,
    warn_after_ms: u64,
    silent_since_ms: Option<u64>,
}

impl SilenceDetector {
    pub fn new(threshold_db: f32, warn_after_ms: u64) -> Self {
        Self { threshold_db, warn_after_ms, silent_since_ms: None }
    }

    pub fn configure(&mut self, threshold_db: f32, warn_after_ms: u64) {
        self.threshold_db = threshold_db;
        self.warn_after_ms = warn_after_ms;
    }

    /// Returns true when the warning should be shown.
    pub fn observe(&mut self, interleaved: &[f32], now_ms: u64) -> bool {
        if peak_db(interleaved) >= self.threshold_db {
            self.silent_since_ms = None;
            return false;
        }
        let since = *self.silent_since_ms.get_or_insert(now_ms);
        now_ms.saturating_sub(since) >= self.warn_after_ms
    }
}

/// Stereo delay line for latency compensation (mix vs plugin chain).
pub struct DelayLine {
    buffer: Vec<[f32; 2]>,
    write: usize,
    delay_frames: usize,
}

impl DelayLine {
    pub fn new(max_delay_frames: usize) -> Self {
        Self {
            buffer: vec![[0.0, 0.0]; max_delay_frames.max(1)],
            write: 0,
            delay_frames: 0,
        }
    }

    pub fn set_delay_frames(&mut self, frames: usize) {
        self.delay_frames = frames.min(self.buffer.len() - 1);
    }

    pub fn process(&mut self, interleaved_stereo: &mut [f32]) {
        let capacity = self.buffer.len();
        for frame in interleaved_stereo.chunks_exact_mut(2) {
            self.buffer[self.write] = [frame[0], frame[1]];
            let read = (self.write + capacity - self.delay_frames) % capacity;
            frame[0] = self.buffer[read][0];
            frame[1] = self.buffer[read][1];
            self.write = (self.write + 1) % capacity;
        }
    }
}

/// PCM frame framing on stdout: 'FXP1' | bus u8 | channels u8 |
/// frames u16 LE | seq u32 LE | f32 LE samples.
pub fn encode_pcm_frame(bus: u8, channels: u8, seq: u32, samples: &[f32], out: &mut Vec<u8>) {
    let frames = if channels == 0 { 0 } else { samples.len() / channels as usize };
    out.extend_from_slice(b"FXP1");
    out.push(bus);
    out.push(channels);
    out.extend_from_slice(&(frames as u16).to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sanitize(*sample).to_le_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gate_opens_loud_and_closes_quiet() {
        let mut gate = Gate::new();
        let params = GateParams { threshold_db: -20.0, attack_ms: 1.0, hold_ms: 10.0, release_ms: 10.0, ..Default::default() };
        let mut loud = vec![0.5f32; 4800 * 2];
        gate.process(&params, &mut loud);
        assert!(loud[loud.len() - 1].abs() > 0.4);
        let mut quiet = vec![0.001f32; 48000 * 2];
        gate.process(&params, &mut quiet);
        assert!(quiet[quiet.len() - 1].abs() < 0.0005);
    }

    #[test]
    fn gate_bypass_untouched() {
        let mut gate = Gate::new();
        let params = GateParams { bypassed: true, ..Default::default() };
        let mut buf = vec![0.25f32, -0.25];
        gate.process(&params, &mut buf);
        assert_eq!(buf, vec![0.25, -0.25]);
    }

    #[test]
    fn mixer_pan_and_solo() {
        let input = vec![1.0f32, 0.0, 0.0, 1.0];
        let mut out = vec![0.0f32; 4];
        mix_strip(&Strip::default(), false, &input, &mut out);
        assert!(out[0] > 0.6 && out[1] == 0.0 && out[3] > 0.6);
        let mut out2 = vec![0.0f32; 4];
        mix_strip(&Strip { muted: true, ..Default::default() }, false, &input, &mut out2);
        assert_eq!(out2, vec![0.0; 4]);
        let (l, r) = pan_gains(-1.0);
        assert!(l > 0.99 && r.abs() < 0.01);
    }

    #[test]
    fn preamp_percent_is_linear_input_gain() {
        // 100% unity, 50% = -6.0 dB, 200% = +6.0 dB, 0% silence.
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
        // Out-of-range values clamp instead of exploding.
        let mut clamped = vec![0.25f32];
        apply_preamp(&mut clamped, 10_000.0);
        assert_eq!(clamped, vec![0.5]);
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
    fn silence_detector_warns_after_threshold_time() {
        let mut detector = SilenceDetector::new(-70.0, 3000);
        assert!(!detector.observe(&[0.0, 0.0], 0));
        assert!(!detector.observe(&[0.0, 0.0], 2999));
        assert!(detector.observe(&[0.0, 0.0], 3000));
        assert!(!detector.observe(&[0.5, 0.5], 3001));
    }

    #[test]
    fn framing_roundtrip_header() {
        let mut out = Vec::new();
        encode_pcm_frame(1, 2, 7, &[0.5, -0.5, 0.25, -0.25], &mut out);
        assert_eq!(&out[0..4], b"FXP1");
        assert_eq!(out[4], 1);
        assert_eq!(out[5], 2);
        assert_eq!(u16::from_le_bytes([out[6], out[7]]), 2);
        assert_eq!(u32::from_le_bytes([out[8], out[9], out[10], out[11]]), 7);
        assert_eq!(out.len(), 12 + 16);
    }

    #[test]
    fn delay_line_delays() {
        let mut delay = DelayLine::new(4800);
        delay.set_delay_frames(2);
        let mut buf = vec![1.0f32, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        delay.process(&mut buf);
        assert_eq!(buf[4], 1.0);
    }
}
