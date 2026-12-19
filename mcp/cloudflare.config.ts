import {defineConfig,bindings} from 'cf/config';

export default defineConfig(({mode}) => {
  const staging = mode !== 'production';
  const local = mode === 'development';
  const host = local ? '127.0.0.1:8788' : staging ? 'alert-evidence-staging.m1ngshum.com' : 'alert-evidence.m1ngshum.com';
  return {
    worker:{
      name:staging ? 'alert-evidence-review-staging' : 'alert-evidence-review',
      entrypoint:'./dist/worker.js',
      compatibilityDate:'2026-11-13',
      workersDev:false,
      domains:local ? [] : [host],
      // Free rejects custom limits metadata; the application makes no outward requests.
      observability:{enabled:false,logs:{enabled:false,invocationLogs:false,persist:false},traces:{enabled:false}},
      env:{
        ALLOWED_HOSTS:bindings.text(host),
        RATE_LIMITER:bindings.rateLimit({namespace:staging ? '2026111301' : '2026111302',simple:{limit:30,period:60}})
      }
    }
  };
});
