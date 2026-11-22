import { startErrorReporting } from './common/monitoring/error-reporting';

// Imported by main.ts right after the env files are read and before Nest or Express load, as Sentry needs to be started before the modules it instruments. Off unless SENTRY_DSN is set.
startErrorReporting();
