import { FastifyHelmetOptions } from '@fastify/helmet';

export const HelmetOptions: FastifyHelmetOptions = {
  contentSecurityPolicy: {
    directives: {
      'default-src': ["'self'"],
      'base-uri': ["'self'"],
      'block-all-mixed-content': [],
      'form-action': ["'self'"],
      'frame-ancestors': ["'self'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'object-src': ["'none'"],
      // No inline scripts, so injected markup cannot run any. The frontend is
      // built without inlining its critical css, which needs one.
      'script-src': ["'self'"],
      'style-src': ["'self'", "'unsafe-inline'"],
    },
    useDefaults: false,
    reportOnly: false,
  },
  // Require any external content to have CORS set
  crossOriginEmbedderPolicy: true,
  // Destroy reference to global object on new page
  crossOriginOpenerPolicy: true,
  crossOriginResourcePolicy: true,
  // Do not send referrer header
  referrerPolicy: true,
  // Ensure browser doesnt connect with HTTP. Only to this host, the ones below
  // it may be served by something else that does not use HTTPS.
  hsts: { includeSubDomains: false },
  noSniff: true,
  originAgentCluster: true,
  // Prevent prefetching of dns
  dnsPrefetchControl: true,
  // We aint targeting IE, but it cant hurt
  ieNoOpen: true,
  // Only allow in iframe of same origin
  frameguard: true,
  permittedCrossDomainPolicies: true,
  hidePoweredBy: true,
  // Requires nonce for every stylesheet, this is too much work so we disable it
  enableCSPNonces: false,
  xssFilter: true,
};
