// Docker health check. The watcher and the settler have no HTTP port: a running process is their health.
if (process.env.ROLE === "watcher" || process.env.ROLE === "settler") process.exit(0);
fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/api/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));
