import { serverApiUrlOf } from './server-env-schema'

describe('serverApiUrlOf', () => {
  const open = 'https://api.example.com'

  it('is the internal address of the api when the deployment gives one', () => {
    expect(serverApiUrlOf({ API_INTERNAL_URL: 'http://api:8080' }, open)).toBe('http://api:8080')
  })

  it('drops a slash at the end, which would double the one of the path', () => {
    expect(serverApiUrlOf({ API_INTERNAL_URL: 'http://api:8080//' }, open)).toBe('http://api:8080')
  })

  it('is the public one with none, absent or empty', () => {
    expect(serverApiUrlOf({}, open)).toBe(open)
    expect(serverApiUrlOf({ API_INTERNAL_URL: '' }, open)).toBe(open)
  })

  it('refuses an address that is not http, naming the variable', () => {
    expect(() => serverApiUrlOf({ API_INTERNAL_URL: 'api:8080' }, open)).toThrow('API_INTERNAL_URL')
  })
})
