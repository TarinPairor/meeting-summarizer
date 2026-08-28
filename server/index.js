import 'dotenv/config'
import express from 'express'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'

const app = express()
const server = createServer(app)
const browserSockets = new WebSocketServer({ noServer: true })
const port = Number(process.env.PORT) || 8787
const rootDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDirectory = path.join(rootDirectory, 'dist')
const supportedSampleRates = new Set(['8000', '16000', '22050', '24000', '44100', '48000'])
const HARDCODED_USERNAME = 'tarin'

server.on('upgrade', (request, socket, head) => {
  const requestUrl = new URL(request.url || '/', `http://${request.headers.host}`)
  if (requestUrl.pathname !== '/api/realtime-transcription') {
    socket.destroy()
    return
  }

  browserSockets.handleUpgrade(request, socket, head, (browserSocket) => {
    browserSockets.emit('connection', browserSocket, request, requestUrl)
  })
})

browserSockets.on('connection', (browserSocket, _request, requestUrl) => {
  const apiKey = process.env.GROK_API_KEY
  if (!apiKey) {
    browserSocket.send(JSON.stringify({
      type: 'error',
      error: 'API key is missing from the server environment.',
    }))
    browserSocket.close(1011, 'Server configuration error')
    return
  }

  const requestedRate = requestUrl.searchParams.get('sample_rate') || '16000'
  const sampleRate = supportedSampleRates.has(requestedRate) ? requestedRate : '16000'
  const xaiUrl = new URL('wss://api.x.ai/v1/stt')
  xaiUrl.searchParams.set('sample_rate', sampleRate)
  xaiUrl.searchParams.set('encoding', 'pcm')
  xaiUrl.searchParams.set('interim_results', 'true')
  xaiUrl.searchParams.set('endpointing', '300')
  xaiUrl.searchParams.set('smart_turn', '0.7')
  xaiUrl.searchParams.set('smart_turn_timeout', '2000')

  const upstreamSocket = new WebSocket(xaiUrl, {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  const pendingMessages = []

  upstreamSocket.on('open', () => {
    for (const message of pendingMessages.splice(0)) {
      upstreamSocket.send(message.data, { binary: message.isBinary })
    }
  })

  upstreamSocket.on('message', (data, isBinary) => {
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.send(data, { binary: isBinary })
    }
  })

  upstreamSocket.on('error', (error) => {
    console.error('Transcription service connection failed:', error.message)
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.send(JSON.stringify({
        type: 'error',
        error: 'Could not connect to the transcription service.',
      }))
    }
  })

  upstreamSocket.on('close', (code, reason) => {
    if (browserSocket.readyState === WebSocket.OPEN) {
      browserSocket.close(code === 1000 ? 1000 : 1011, reason.toString().slice(0, 120))
    }
  })

  browserSocket.on('message', (data, isBinary) => {
    if (upstreamSocket.readyState === WebSocket.OPEN) {
      upstreamSocket.send(data, { binary: isBinary })
    } else if (upstreamSocket.readyState === WebSocket.CONNECTING) {
      pendingMessages.push({ data, isBinary })
    }
  })

  browserSocket.on('close', () => {
    if (upstreamSocket.readyState === WebSocket.OPEN || upstreamSocket.readyState === WebSocket.CONNECTING) {
      upstreamSocket.close(1000, 'Browser disconnected')
    }
  })
})

app.use(express.json())

app.post('/api/login', (request, response) => {
  const { username, password } = request.body || {}
  if (!process.env.PASSWORD) {
    response.status(503).json({ ok: false, error: 'Server password not configured.' })
    return
  }
  if (username === HARDCODED_USERNAME && password === process.env.PASSWORD) {
    response.json({ ok: true })
    return
  }
  response.status(401).json({ ok: false, error: 'Invalid username or password.' })
})

app.use(express.static(distDirectory))
app.use((request, response, next) => {
  if (request.method === 'GET' && request.accepts('html')) {
    response.sendFile(path.join(distDirectory, 'index.html'))
    return
  }
  next()
})

server.listen(port, '127.0.0.1', () => {
  console.log(`Server listening on http://127.0.0.1:${port}`)
  console.log(`PASSWORD env var is ${process.env.PASSWORD ? 'set' : 'NOT set'}`)
})
