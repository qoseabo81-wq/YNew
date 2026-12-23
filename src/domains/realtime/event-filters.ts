export interface RealtimeEventOptions {
  listenTyping?: boolean;
  updatePresence?: boolean;
}

export function shouldEmitTyping(options: RealtimeEventOptions): boolean {
  return options.listenTyping === true;
}

export function shouldEmitPresence(options: RealtimeEventOptions): boolean {
  return options.updatePresence === true;
}
