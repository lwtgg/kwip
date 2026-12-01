import { recordPageResponse } from '../utils/traffic'

export default defineNitroPlugin((nitro) => {
  nitro.hooks.hook('beforeResponse', (event, response) => recordPageResponse(event, response.body))
})
