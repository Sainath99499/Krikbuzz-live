import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const instance = createApp();

instance.listen(port).then((actualPort) => {
  console.log(`Krikbuzz Live listening on http://localhost:${actualPort}`);
  console.log(`Demo match: /api/matches/demo  WebSocket: /ws?matchId=demo`);
  if (!process.env.JWT_SECRET) {
    console.warn('JWT_SECRET is not set — using a development secret. Set it in production.');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await instance.close();
    process.exit(0);
  });
}
