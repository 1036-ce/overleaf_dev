import GitBridgeRouter from './app/src/GitBridgeRouter.mjs'
import GitBridgeDeletionHandler from './app/src/GitBridgeDeletionHandler.mjs'

/** @import { WebModule } from "../../types/web-module" */

/** @type {WebModule} */
const GitBridgeModule = {
  dependencies: ['oauth2-server'],
  router: GitBridgeRouter,
  hooks: {
    promises: {
      projectExpired: GitBridgeDeletionHandler.deleteProjectFromGitBridge,
    },
  },
}

export default GitBridgeModule
