import { execFile } from 'node:child_process'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const ROOT = resolve(__dirname, '../../../..')

// The guard of what jest can not see (see the fixture): a new version of the SDK that wraps or copies the errors of the transport would
// turn a lost store into a refusal, or let what a store writes decide again, and this is what would say it
describe('what leaves the storage in a Node process, against stores that misbehave', () => {
  it('tells a store that is not there from one that refuses', async () => {
    const { stdout } = await promisify(execFile)(
      resolve(ROOT, 'node_modules/.bin/tsx'),
      [
        '--tsconfig',
        resolve(ROOT, 'tsconfig.base.json'),
        resolve(__dirname, 'storage-realm.fixture.ts')
      ],
      { cwd: ROOT, timeout: 90_000 }
    )
    // `asked` is how many times the store was asked: 3 means the SDK still retried, so the reduction comes after its retries. The two
    // dressed up refusals are asked 3 times because the SDK decides that on what the store wrote (a limit written in the plan)
    expect(JSON.parse(stdout)).toEqual({
      refused: 'StorageUnavailableError ECONNREFUSED',
      reset: 'StorageUnavailableError ECONNRESET, asked 3',
      refusal: 'StorageRefusedError, asked 1',
      cutBody: 'StorageUnavailableError ECONNRESET, asked 3',
      silentBody: 'StorageUnavailableError IdleBody, asked 1',
      mute: 'StorageUnavailableError TimeoutError, asked 3',
      notHttp: 'StorageUnavailableError HPE_INVALID_HEADER_TOKEN, asked 1',
      dressedAsLost: 'StorageRefusedError, asked 3',
      dressedAsTimeOut: 'StorageRefusedError, asked 3'
    })
  }, 120_000)
})
