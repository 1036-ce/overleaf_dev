import '../../../../../test/acceptance/src/helpers/InitApp.mjs'
import MockChatApi from '../../../../../test/acceptance/src/mocks/MockChatApi.mjs'
import MockDocstoreApi from '../../../../../test/acceptance/src/mocks/MockDocstoreApi.mjs'
import MockDocUpdaterApi from '../../../../../test/acceptance/src/mocks/MockDocUpdaterApi.mjs'
import MockGitBridgeApi from '../../../../../test/acceptance/src/mocks/MockGitBridgeApi.mjs'
import MockHistoryBackupDeletionApi from '../../../../../test/acceptance/src/mocks/MockHistoryBackupDeletionApi.mjs'
import MockProjectHistoryApi from '../../../../../test/acceptance/src/mocks/MockProjectHistoryApi.mjs'
import MockV1HistoryApi from '../../../../../test/acceptance/src/mocks/MockV1HistoryApi.mjs'

const mockOpts = {
  debug: ['1', 'true', 'TRUE'].includes(process.env.DEBUG_MOCKS),
}

MockChatApi.initialize(23010, mockOpts)
MockDocstoreApi.initialize(23016, mockOpts)
MockDocUpdaterApi.initialize(23003, mockOpts)
MockGitBridgeApi.initialize(28000, mockOpts)
MockHistoryBackupDeletionApi.initialize(23101, mockOpts)
MockProjectHistoryApi.initialize(23054, mockOpts)
MockV1HistoryApi.initialize(23100, mockOpts)
