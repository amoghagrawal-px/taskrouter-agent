import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const app = createApp({ config: loadConfig() });
export default app;
