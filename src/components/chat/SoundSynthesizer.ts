// Web Audio API Ringtone and Sound Effects synthesizer
// Dark-themed, sleek, minimal harmonic chimes matching Socium's aesthetic.
class SoundSynthesizer {
  private audioCtx: AudioContext | null = null;
  private ringtoneInterval: ReturnType<typeof setInterval> | null = null;

  private initCtx() {
    if (!this.audioCtx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx) {
        this.audioCtx = new AudioCtx();
      }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  /**
   * Plays a single soft low-pass filtered note with smooth attack & tail.
   */
  private triggerSoftTone(
    ctx: AudioContext,
    filter: BiquadFilterNode,
    freq: number,
    startTime: number,
    duration: number,
    peakGain: number
  ) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(filter);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  /**
   * "Midnight Pulse" — Socium's dark, sleek, minimalist two-pulse ringtone
   * voiced in a warm low-mid A-minor9 chord, gently low-pass filtered.
   */
  startRinging() {
    this.stopRinging();
    this.initCtx();

    const playPulse = () => {
      try {
        if (!this.audioCtx) return;
        const ctx = this.audioCtx;
        const now = ctx.currentTime;

        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(850, now);
        filter.Q.setValueAtTime(0.7, now);
        filter.connect(ctx.destination);

        // Pulse 1: warm root + fifth (A3 + E4)
        this.triggerSoftTone(ctx, filter, 220.0, now, 0.55, 0.085);
        this.triggerSoftTone(ctx, filter, 329.63, now + 0.02, 0.52, 0.045);

        // Pulse 2: sleek floating lift (E4 + B4)
        this.triggerSoftTone(ctx, filter, 329.63, now + 0.22, 1.05, 0.07);
        this.triggerSoftTone(ctx, filter, 493.88, now + 0.24, 1.0, 0.032);
      } catch (e) {
        console.warn('Ringtone synth audio context error:', e);
      }
    };

    playPulse();
    this.ringtoneInterval = setInterval(playPulse, 2600);
  }

  stopRinging() {
    if (this.ringtoneInterval) {
      clearInterval(this.ringtoneInterval);
      this.ringtoneInterval = null;
    }
  }

  playHangup() {
    this.stopRinging();
    this.initCtx();
    try {
      if (!this.audioCtx) return;
      const ctx = this.audioCtx;
      const now = ctx.currentTime;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(700, now);
      filter.connect(ctx.destination);

      this.triggerSoftTone(ctx, filter, 293.66, now, 0.18, 0.08);
      this.triggerSoftTone(ctx, filter, 196.0, now + 0.08, 0.26, 0.07);
    } catch (e) {
      console.warn('Hangup audio synth error:', e);
    }
  }

  playAnswer() {
    this.stopRinging();
    this.initCtx();
    try {
      if (!this.audioCtx) return;
      const ctx = this.audioCtx;
      const now = ctx.currentTime;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(900, now);
      filter.connect(ctx.destination);

      this.triggerSoftTone(ctx, filter, 261.63, now, 0.16, 0.07);
      this.triggerSoftTone(ctx, filter, 392.0, now + 0.07, 0.24, 0.07);
    } catch (e) {
      console.warn('Answer audio synth error:', e);
    }
  }

  /**
   * Releases the WebAudio AudioContext once connected/ended so iOS AVAudioSession
   * yields audio routing cleanly back to WebRTC voice chat (earpiece by default).
   */
  releaseAudioContext() {
    this.stopRinging();
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = null;
      try {
        if (ctx.state !== 'closed') {
          ctx.close().catch(() => {});
        }
      } catch (_) {}
    }
  }
}

export const synth = new SoundSynthesizer();
