import OAuth2Server from '@node-oauth/oauth2-server'
import Oauth2ServerModel from './Oauth2ServerModel.mjs'

const server = new OAuth2Server({
  model: Oauth2ServerModel,
  allowBearerTokensInQueryString: false,
})

export default {
  server,
  Request: OAuth2Server.Request,
  Response: OAuth2Server.Response,
}
