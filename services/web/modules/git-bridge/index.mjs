import GitBridgeRouter from './app/src/GitBridgeRouter.mjs'

/** @import { WebModule } from "../../types/web-module" */

/** @type {WebModule} */
const GitBridgeModule = {
  dependencies: ['oauth2-server'],
  router: GitBridgeRouter,
}

export default GitBridgeModule
