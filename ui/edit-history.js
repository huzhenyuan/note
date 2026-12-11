const GROUP_DELAY = 550;
const HISTORY_LIMIT = 120;

export class EditHistory {
  #undo = [];
  #redo = [];
  #group = null;

  record(previous, typing = null, now = performance.now()) {
    const group = this.#group;
    const adjacent = typing && group && typing.key === group.key &&
      typing.start === group.end && now - group.time <= GROUP_DELAY;
    if (!adjacent) {
      this.#undo.push(previous);
      if (this.#undo.length > HISTORY_LIMIT) this.#undo.shift();
    }
    this.#redo.length = 0;
    this.#group = typing ? {...typing, time: now} : null;
  }

  step(current, redo = false) {
    this.stopGrouping();
    const from = redo ? this.#redo : this.#undo;
    const to = redo ? this.#undo : this.#redo;
    const previous = from.pop();
    if (previous) to.push(current);
    return previous;
  }

  stopGrouping() {
    this.#group = null;
  }
}

export function typingGroup(inputType, key, before, after) {
  if (!before || !after || before.start !== before.end || after.start !== after.end) return null;
  if (!["insertText", "deleteContentBackward", "deleteContentForward"].includes(inputType)) return null;
  return {key: key + ":" + inputType, start: before.start, end: after.start};
}
