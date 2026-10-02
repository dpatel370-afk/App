/** Server-Sent Events hub: one channel per household. */
export function createLiveHub() {
  const channels = new Map(); // householdId -> Set<res>

  setInterval(() => {
    for (const set of channels.values()) for (const res of set) res.write(': ping\n\n');
  }, 25_000).unref();

  return {
    subscribe(householdId, res) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      if (!channels.has(householdId)) channels.set(householdId, new Set());
      channels.get(householdId).add(res);
      res.on('close', () => {
        const set = channels.get(householdId);
        set?.delete(res);
        if (set?.size === 0) channels.delete(householdId);
      });
    },

    publish(householdId, type, data = {}) {
      const set = channels.get(householdId);
      if (!set) return;
      const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const res of set) res.write(frame);
    },
  };
}
