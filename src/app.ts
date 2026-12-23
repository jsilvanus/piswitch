import Fastify, { type FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import { SwitchEventBroker } from "./events.js";
import type { VideoMixerAdapter } from "./types.js";
import { AtemAdapter } from "./adapters/atem-adapter.js";
import { PiSoftwareAdapter } from "./adapters/pi-software-adapter.js";
import { MockAdapter } from "./adapters/mock-adapter.js";
import { RoutingStore } from "./routing/routing-store.js";
import { decide, PUBLIC_ROUTES } from "./access.js";
import { MatrixRouter } from "./routing/matrix-router.js";
import { registerStatusRoutes } from "./routes/status-routes.js";
import { registerEventsRoutes } from "./routes/events-routes.js";
import { registerVideoMixerRoutes } from "./routes/video-mixer-routes.js";
import { registerRoutingRoutes } from "./routes/routing-routes.js";
import { registerMediaPoolRoutes } from "./routes/media-pool-routes.js";
import { MediaPoolManager } from "./media-pool/media-pool-manager.js";

export interface BuildAppResult {
  app: FastifyInstance;
  mixer: VideoMixerAdapter;
  eventBroker: SwitchEventBroker;
  routingStore: RoutingStore;
  mediaPoolManager: MediaPoolManager;
}

export function buildApp(config: AppConfig, customMixer?: VideoMixerAdapter, customRoutingStore?: RoutingStore): BuildAppResult {
  const app = Fastify({
    trustProxy: true,
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
    },
  });

  const eventBroker = new SwitchEventBroker();
  const routingStore =
    customRoutingStore ??
    new RoutingStore({
      atemDynamicInput: config.atemDynamicInput,
      atlonaAtemOutput: config.atlonaAtemOutput,
    });

  let mixer: VideoMixerAdapter;
  if (customMixer) {
    mixer = customMixer;
  } else if (config.backend === "atem") {
    mixer = new AtemAdapter({
      logger: app.log,
      stateMinIntervalMs: config.stateMinIntervalMs,
      logPaths: config.logAtemPaths,
    });
  } else if (config.backend === "mock") {
    mixer = new MockAdapter();
  } else {
    mixer = new PiSoftwareAdapter();
  }

  // Forward mixer state changes to SSE broker
  mixer.onStateChange((state) => {
    eventBroker.emit({ type: "video-mixer", data: state });
    eventBroker.emit({ type: "atem", data: state });
  });

  // Access levels (piecosystem docs/access-levels.md). `off` keeps the legacy key check below unchanged.
  const access = config.access ?? { mode: "off" as const, keys: [] };
  if (access.mode !== "off") {
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "OPTIONS") return;
      // Loopback and PISWITCH_AUTH_ALLOWED_HOSTS stay exempt, as before.
      if (config.allowedHosts.includes(request.ip || "")) return;
      const pattern = request.routeOptions?.url ?? request.url.split("?")[0] ?? request.url;
      if (PUBLIC_ROUTES.has(`${request.method} ${pattern}`)) return;
      const decision = decide(request.method, pattern, request.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        request.log.warn({ event: "access_would_refuse", route: `${request.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      if (decision.status === 403) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Access level too low" } });
      return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Missing or unknown access key" } });
    });
  } else if (config.apiKey) {
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "GET" || request.method === "OPTIONS" || request.method === "HEAD") {
        return;
      }
      if (request.url === "/health") return;

      const ip = request.ip || "";
      if (config.allowedHosts.includes(ip)) {
        return;
      }

      const keyHeader = request.headers["x-api-key"];
      const authHeader = request.headers.authorization;
      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

      if (keyHeader === config.apiKey || bearer === config.apiKey) {
        return;
      }

      return reply.code(401).send({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid API key" },
      });
    });
  }

  const matrixRouter = new MatrixRouter(config, routingStore);
  const mediaPoolManager = new MediaPoolManager(mixer);

  // Register routes
  registerStatusRoutes(app, mixer);
  registerEventsRoutes(app, eventBroker, mixer);
  registerVideoMixerRoutes(app, mixer, { matrixRouter, routingStore });
  registerRoutingRoutes(app, routingStore);
  registerMediaPoolRoutes(app, mediaPoolManager, mixer);

  return { app, mixer, eventBroker, routingStore, mediaPoolManager };
}
