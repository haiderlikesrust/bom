// Docker health check. The watcher has no HTTP port: a running process is its health.
if (process.env.ROLE === "watcher") process.exit(0);
fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
