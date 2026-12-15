import http from 'node:http';
import { createExecutionServiceApp } from './server.js';

const PORT = Number(process.env.EXECUTION_SERVICE_PORT || process.env.PORT || 5000);
const HOST = '0.0.0.0';

async function startExecutionServer(): Promise<void> {
  const { app, manager } = createExecutionServiceApp();
  await manager.init();

  const server = http.createServer(app);

  const shutdown = () => {
    console.log('Shutting down Linux Execution Service...');
    void manager.shutdown().finally(() => {
      server.close(() => process.exit(0));
    });
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  server.listen(PORT, HOST, () => {
    console.log(
      `PicoCTF Linux Execution Service running on http://${HOST}:${PORT} (driver=${manager.getDriverKind()}, realProcesses=${manager.executesRealLinuxProcesses()})`
    );
  });
}

startExecutionServer().catch((err) => {
  console.error('Failed to start Linux Execution Service:', err);
  process.exit(1);
});
