import GracefulShutdown from '../../app/src/infrastructure/GracefulShutdown.mjs'
import GitBridgeRouter from './app/src/GitBridgeRouter.mjs'
import GitBridgeDeletionHandler from './app/src/GitBridgeDeletionHandler.mjs'
import GitBridgePushHandler from './app/src/GitBridgePushHandler.mjs'

/** @import { WebModule } from "../../types/web-module" */

let shutdownHookRegistered = false

/** @type {WebModule} */
const GitBridgeModule = {
  dependencies: ['oauth2-server'],
  router: GitBridgeRouter,
  hooks: {
    promises: {
      projectExpired: GitBridgeDeletionHandler.deleteProjectFromGitBridge,
    },
  },
  async start() {
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true
      GracefulShutdown.addRequiredCleanupHandlerBeforeDrainingConnections(
        'git-bridge-pushes',
        () => GitBridgePushHandler.drainActivePushes()
      )
    }
  },
}

export default GitBridgeModule
