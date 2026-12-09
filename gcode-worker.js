import { parseGcode } from './gcode.js'

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: parseGcode(data) })
  } catch (error) {
    self.postMessage({ error: error.message })
  }
}
