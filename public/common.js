export const $ = (id) => document.getElementById(id);

export const digits = (text) => String(text).replace(/\D/g, '').slice(0, 6);

export const formatCode = (code) => (code.length > 3 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

// A WebSocket to the signaling server that reconnects by itself. The server greets
// every new connection with a "hello" message, which is the cue to (re)join.
export function openSocket({ onMessage, onDown }) {
  let ws;
  let delay = 500;

  function open() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => (delay = 500);
    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      onMessage(message);
    };
    ws.onclose = () => {
      onDown();
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 5000);
    };
  }

  open();
  return {
    send(message) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    },
  };
}
