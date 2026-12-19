using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "no-egress", network = (allow = [])),
    (name = "retained", worker = (
      compatibilityDate = "2026-11-13",
      globalOutbound = "no-egress",
      modules = [
        (name = "entry.js", esModule = "import worker from './worker.js'; export default { fetch(request, env, ctx) { return worker.fetch(request, { ALLOWED_HOSTS: '127.0.0.1:8788', RATE_LIMITER: { async limit() { return { success: true }; } } }, ctx); } };"),
        (name = "worker.js", esModule = embed "worker.js")
      ]
    ))
  ],
  sockets = [(name = "local", address = "127.0.0.1:8788", http = (), service = "retained")]
);
