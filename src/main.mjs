import { createApp } from './app.mjs';
import { createHttpServer } from './server.mjs';

export { createApp, createHttpServer };

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const port = Number(process.env.PORT ?? 8080);
  const app = await createApp();
  const server = createHttpServer(app);
  server.listen(port, () => {
    console.log(`办理接口已启动：http://localhost:${port}`);
    console.log(`已发布版本：${app.policy.list().map((v) => v.versionId).join('、') || '（无）'}`);
  });
}
