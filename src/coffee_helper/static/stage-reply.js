// A committed user turn stays pending until its Omni audio actually starts.
export class StageReply {
  constructor({speak, cancel, schedule = (fn, ms) => globalThis.setTimeout(fn, ms),
               unschedule = timer => globalThis.clearTimeout(timer)}) {
    Object.assign(this, {speak, cancel, schedule, unschedule});
  }
  reset() {
    this.unschedule(this.timer);
    if (this.speaking) this.cancel();
    this.speaking = false;
    this.turn = null;
    this.answered = false;
  }
  event(event) {
    if (event.type === 'coffee.reply.pending') {
      if (!event.turn || event.turn === this.turn) return;
      this.reset();
      this.turn = event.turn;
      this.text = event.text;
      this.timer = this.schedule(() => this.recover(event.turn, 'audio_timeout'), 8000);
    } else if (event.type === 'coffee.reply.blocked' && event.turn === this.turn) {
      this.text = event.text;
      this.recover(event.turn, 'reply_blocked');
    } else if (event.type === 'response.utterance' && event.coffee_turn === this.turn && event.text) {
      // Prefer the verified model answer if its audio never reaches the speaker.
      this.text = event.text;
    }
  }
  playback(turn) {
    if (!turn || turn !== this.turn) return;
    this.unschedule(this.timer);
    if (this.speaking) this.cancel();
    this.speaking = false;
    this.answered = true;
  }
  recover(turn, reason) {
    if (!turn || turn !== this.turn || this.answered) return;
    this.unschedule(this.timer);
    this.answered = true;
    this.speaking = true;
    this.speak(this.text, turn, reason, () => {
      if (this.turn === turn) this.speaking = false;
    });
  }
}
