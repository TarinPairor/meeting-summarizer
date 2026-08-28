import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Clipboard, Download, Laptop, Lock, Mic2, Radio, Square, Trash2 } from 'lucide-react'

type AudioSource = 'microphone' | 'computer'
type RecorderStatus = 'idle' | 'requesting' | 'connecting' | 'listening' | 'stopping' | 'error'

interface TranscriptEntry {
  id: string
  text: string
  time: string
}

interface TranscriptEvent {
  type?: string
  text?: string
  transcript?: { text?: string }
  is_final?: boolean
  speech_final?: boolean
  error?: string | { message?: string }
  message?: string
}

const STATUS_LABELS: Record<RecorderStatus, string> = {
  idle: 'Ready',
  requesting: 'Waiting for access',
  connecting: 'Connecting',
  listening: 'Listening',
  stopping: 'Finishing',
  error: 'Needs attention',
}

const IDLE_LEVELS = Array.from({ length: 44 }, () => 0.08)
const SUPPORTED_SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 44100, 48000])
const TRANSCRIPT_STORAGE_KEY = 'moonline-transcript'

function formatDuration(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, '0')
  const seconds = (totalSeconds % 60).toString().padStart(2, '0')
  return `${minutes}:${seconds}`
}

function convertFloat32ToPcm16(input: Float32Array) {
  const output = new ArrayBuffer(input.length * 2)
  const view = new DataView(output)
  for (let index = 0; index < input.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, input[index]))
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
  }
  return output
}

function getTranscriptText(event: TranscriptEvent) {
  return (event.text ?? event.transcript?.text ?? '').trim()
}

function App() {
  const [source, setSource] = useState<AudioSource>('microphone')
  const [status, setStatus] = useState<RecorderStatus>('idle')
  const [entries, setEntries] = useState<TranscriptEntry[]>([])
  const [liveText, setLiveText] = useState('')
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [levels, setLevels] = useState<number[]>(() => IDLE_LEVELS)
  const [isAuthenticated, setIsAuthenticated] = useState(() => {
    try {
      return sessionStorage.getItem('moonline-auth') === '1'
    } catch {
      return false
    }
  })
  const [loginPassword, setLoginPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const [loginLoading, setLoginLoading] = useState(false)

  const streamRef = useRef<MediaStream | null>(null)
  const auxiliaryTracksRef = useRef<MediaStreamTrack[]>([])
  const socketRef = useRef<WebSocket | null>(null)
  const audioContextRef = useRef<AudioContext | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const animationRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const connectionTimerRef = useRef<number | null>(null)
  const startedAtRef = useRef(0)
  const stopRequestedRef = useRef(false)
  const streamReadyRef = useRef(false)
  const earlyAudioRef = useRef<ArrayBuffer[]>([])
  const lastFinalTextRef = useRef('')

  const transcript = entries.map((entry) => entry.text).join('\n\n')
  const isBusy = ['requesting', 'connecting', 'stopping'].includes(status)
  const isRecording = status === 'listening'

  const releaseAudioResources = useCallback(() => {
    if (animationRef.current) cancelAnimationFrame(animationRef.current)
    animationRef.current = null
    if (processorRef.current) {
      processorRef.current.onaudioprocess = null
      processorRef.current.disconnect()
    }
    processorRef.current = null
    audioContextRef.current?.close().catch(() => undefined)
    audioContextRef.current = null
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    auxiliaryTracksRef.current.forEach((track) => track.stop())
    auxiliaryTracksRef.current = []
    if (timerRef.current) window.clearInterval(timerRef.current)
    timerRef.current = null
    setLevels(IDLE_LEVELS)
  }, [])

  const stopRecording = useCallback(() => {
    if (stopRequestedRef.current) return
    stopRequestedRef.current = true
    streamReadyRef.current = false
    setStatus('stopping')
    releaseAudioResources()

    const socket = socketRef.current
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'audio.done' }))
      connectionTimerRef.current = window.setTimeout(() => socket.close(), 5000)
    } else {
      socket?.close()
      socketRef.current = null
      setStatus('idle')
    }
  }, [releaseAudioResources])

  const getAudioStream = useCallback(async () => {
    if (source === 'microphone') {
      auxiliaryTracksRef.current = []
      return navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    }

    const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
    if (displayStream.getAudioTracks().length === 0) {
      displayStream.getTracks().forEach((track) => track.stop())
      throw new Error('No computer audio was shared. Choose a browser tab or screen and enable “Share audio”.')
    }
    auxiliaryTracksRef.current = displayStream.getVideoTracks()
    return new MediaStream(displayStream.getAudioTracks())
  }, [source])

  const createAudioPipeline = useCallback((stream: MediaStream) => {
    const context = new AudioContext({ sampleRate: 16000 })
    const sampleRate = SUPPORTED_SAMPLE_RATES.has(context.sampleRate) ? context.sampleRate : 16000
    const sourceNode = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    const processor = context.createScriptProcessor(sampleRate <= 24000 ? 2048 : 4096, 1, 1)
    const mutedOutput = context.createGain()
    analyser.fftSize = 128
    analyser.smoothingTimeConstant = 0.82
    mutedOutput.gain.value = 0

    sourceNode.connect(analyser)
    analyser.connect(processor)
    processor.connect(mutedOutput)
    mutedOutput.connect(context.destination)
    audioContextRef.current = context
    processorRef.current = processor

    const frequencyData = new Uint8Array(analyser.frequencyBinCount)
    let frame = 0
    const draw = () => {
      analyser.getByteFrequencyData(frequencyData)
      frame += 1
      if (frame % 3 === 0) {
        setLevels(Array.from({ length: 44 }, (_, index) => {
          const sample = frequencyData[Math.floor((index / 44) * frequencyData.length)] ?? 0
          return Math.max(0.08, sample / 255)
        }))
      }
      animationRef.current = requestAnimationFrame(draw)
    }
    draw()

    return { context, processor, sampleRate }
  }, [])

  const startRecording = useCallback(async () => {
    setError('')
    setLiveText('')
    setStatus('requesting')
    setSeconds(0)
    stopRequestedRef.current = false
    streamReadyRef.current = false
    earlyAudioRef.current = []
    lastFinalTextRef.current = ''

    try {
      const stream = await getAudioStream()
      streamRef.current = stream
      const { context, processor, sampleRate } = createAudioPipeline(stream)
      await context.resume()
      startedAtRef.current = Date.now()

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const socket = new WebSocket(
        `${protocol}//${window.location.host}/api/realtime-transcription?sample_rate=${sampleRate}`,
      )
      socket.binaryType = 'arraybuffer'
      socketRef.current = socket
      setStatus('connecting')

      const endStream = () => stopRecording()
      stream.getTracks().forEach((track) => track.addEventListener('ended', endStream, { once: true }))
      auxiliaryTracksRef.current.forEach((track) => track.addEventListener('ended', endStream, { once: true }))

      processor.onaudioprocess = (audioEvent) => {
        if (stopRequestedRef.current) return
        const pcm = convertFloat32ToPcm16(audioEvent.inputBuffer.getChannelData(0))
        if (streamReadyRef.current && socket.readyState === WebSocket.OPEN) {
          socket.send(pcm)
        } else if (earlyAudioRef.current.length < 40) {
          earlyAudioRef.current.push(pcm)
        }
      }

      connectionTimerRef.current = window.setTimeout(() => {
        if (!streamReadyRef.current) {
          setError('The transcription connection timed out. Check the API key and try again.')
          socket.close()
        }
      }, 10_000)

      socket.addEventListener('message', (messageEvent) => {
        if (typeof messageEvent.data !== 'string') return
        let event: TranscriptEvent
        try {
          event = JSON.parse(messageEvent.data) as TranscriptEvent
        } catch {
          return
        }

        if (event.type === 'transcript.created') {
          streamReadyRef.current = true
          if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current)
          connectionTimerRef.current = null
          for (const pcm of earlyAudioRef.current.splice(0)) socket.send(pcm)
          setStatus('listening')
          timerRef.current = window.setInterval(() => {
            setSeconds(Math.floor((Date.now() - startedAtRef.current) / 1000))
          }, 1000)
          return
        }

        if (event.type === 'transcript.partial') {
          const text = getTranscriptText(event)
          if (event.is_final && event.speech_final) {
            setLiveText('')
            if (text && text !== lastFinalTextRef.current) {
              lastFinalTextRef.current = text
              setEntries((current) => [
                ...current,
                {
                  id: `${Date.now()}-${current.length}`,
                  text,
                  time: formatDuration(Math.floor((Date.now() - startedAtRef.current) / 1000)),
                },
              ])
            }
          } else {
            setLiveText(text)
          }
          return
        }

        if (event.type === 'transcript.done') {
          setLiveText('')
          socket.close(1000, 'Transcription complete')
          return
        }

        if (event.type === 'error') {
          const eventMessage = typeof event.error === 'string' ? event.error : event.error?.message
          setError(eventMessage || event.message || 'Transcription failed.')
        }
      })

      socket.addEventListener('close', () => {
        if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current)
        connectionTimerRef.current = null
        socketRef.current = null
        streamReadyRef.current = false
        releaseAudioResources()
        setStatus(stopRequestedRef.current ? 'idle' : 'error')
        if (!stopRequestedRef.current) {
          setError((current) => current || 'The transcription connection closed unexpectedly.')
        }
      })

      socket.addEventListener('error', () => {
        setError('Could not open the transcription connection. Check the server and API key.')
      })
    } catch (caughtError) {
      releaseAudioResources()
      const message = caughtError instanceof Error ? caughtError.message : 'Audio access could not be started.'
      setError(message.includes('Permission') || message.includes('denied')
        ? 'Audio access was blocked. Allow access in your browser settings and try again.'
        : message)
      setStatus('error')
    }
  }, [createAudioPipeline, getAudioStream, releaseAudioResources, stopRecording])

  const selectSource = (nextSource: AudioSource) => {
    if (isRecording || isBusy) return
    setSource(nextSource)
    setError('')
    if (status === 'error') setStatus('idle')
  }

  const copyTranscript = async () => {
    if (!transcript) return
    await navigator.clipboard.writeText(transcript)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1400)
  }

  const downloadTranscript = () => {
    if (!transcript) return
    const blob = new Blob([transcript], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `transcript-${new Date().toISOString().slice(0, 10)}.txt`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const clearTranscript = () => {
    lastFinalTextRef.current = ''
    setEntries([])
    setLiveText('')
    try {
      localStorage.removeItem(TRANSCRIPT_STORAGE_KEY)
    } catch {
      // ignore storage errors
    }
  }

  const handleLogin = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setLoginError('')
    setLoginLoading(true)
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tarin', password: loginPassword }),
      })
      if (response.ok) {
        sessionStorage.setItem('moonline-auth', '1')
        setIsAuthenticated(true)
      } else {
        const data = (await response.json().catch(() => ({}))) as { error?: string }
        setLoginError(data.error || 'Login failed.')
      }
    } catch {
      setLoginError('Could not reach the server.')
    } finally {
      setLoginLoading(false)
    }
  }

  useEffect(() => {
    try {
      const saved = localStorage.getItem(TRANSCRIPT_STORAGE_KEY)
      if (saved) {
        const parsed = JSON.parse(saved) as TranscriptEntry[]
        if (Array.isArray(parsed)) setEntries(parsed)
      }
    } catch {
      // ignore corrupted or unavailable storage
    }
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem(TRANSCRIPT_STORAGE_KEY, JSON.stringify(entries))
    } catch {
      // ignore storage errors (e.g. quota exceeded)
    }
  }, [entries])

  useEffect(() => () => {
    stopRequestedRef.current = true
    if (connectionTimerRef.current) window.clearTimeout(connectionTimerRef.current)
    socketRef.current?.close()
    releaseAudioResources()
  }, [releaseAudioResources])

  if (!isAuthenticated) {
    return (
      <div className="login-overlay">
        <form className="login-card" onSubmit={handleLogin}>
          <h2>Sign in</h2>
          <p>Enter the password to continue.</p>
          <label className="login-field">
            <span>Username</span>
            <input type="text" value="tarin" readOnly />
          </label>
          <label className="login-field">
            <span>Password</span>
            <input
              type="password"
              value={loginPassword}
              onChange={(event) => setLoginPassword(event.target.value)}
              autoFocus
              required
            />
          </label>
          {loginError ? <p className="login-error" role="alert">{loginError}</p> : null}
          <button type="submit" className="record-button" disabled={loginLoading}>
            <Lock size={17} />
            {loginLoading ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    )
  }

  return (
    <div className="app-shell">
      <main id="top" className="workspace">
        <section className="control-panel" aria-labelledby="page-title">
          <div className="intro">
            <p className="eyebrow">Meeting transcription</p>
            <h1 id="page-title">Catch every word,<br /><span>as it happens.</span></h1>
            <p className="lede">Live captions appear while your meeting is in progress. Pick a source, press record, and see speech appear in under a second.</p>
          </div>

          <div className="source-section">
            <div className="section-heading">
              <span>Audio source</span>
              <span className="selection-label">{source === 'microphone' ? 'External input' : 'Computer output'}</span>
            </div>
            <div className="source-switch" role="radiogroup" aria-label="Audio source">
              <button
                className={source === 'microphone' ? 'source-option active' : 'source-option'}
                onClick={() => selectSource('microphone')}
                role="radio"
                aria-checked={source === 'microphone'}
                disabled={isRecording || isBusy}
              >
                <span className="icon-box"><Mic2 size={21} strokeWidth={1.8} /></span>
                <span><strong>Microphone</strong><small>Built-in or external mic</small></span>
                <span className="radio-check">{source === 'microphone' ? <Check size={13} strokeWidth={3} /> : null}</span>
              </button>
              <button
                className={source === 'computer' ? 'source-option active' : 'source-option'}
                onClick={() => selectSource('computer')}
                role="radio"
                aria-checked={source === 'computer'}
                disabled={isRecording || isBusy}
              >
                <span className="icon-box"><Laptop size={21} strokeWidth={1.8} /></span>
                <span><strong>Computer audio</strong><small>Tab, meeting, or media</small></span>
                <span className="radio-check">{source === 'computer' ? <Check size={13} strokeWidth={3} /> : null}</span>
              </button>
            </div>
            <p className="source-help">
              {source === 'computer'
                ? 'In the share picker, choose a tab or screen and turn on “Share audio”. Chrome works best.'
                : 'Your browser will ask for microphone access when recording starts.'}
            </p>
          </div>

          <div className="recorder-card">
            <div className="recorder-status">
              <span className={`status-light ${isRecording ? 'live' : ''}`} />
              <span>{STATUS_LABELS[status]}</span>
              <time>{formatDuration(seconds)}</time>
            </div>
            <div className={`waveform ${isRecording ? 'active' : ''}`} aria-label={isRecording ? 'Live audio level' : 'Audio level idle'}>
              {levels.map((level, index) => (
                <i key={index} style={{ height: `${Math.max(3, level * 48)}px` }} />
              ))}
            </div>
            <button
              className={isRecording ? 'record-button stop' : 'record-button'}
              onClick={isRecording ? stopRecording : startRecording}
              disabled={isBusy}
            >
              <span className="record-icon">{isRecording ? <Square size={18} fill="currentColor" /> : <Radio size={20} />}</span>
              {status === 'requesting' ? 'Allow audio access' : status === 'connecting' ? 'Connecting…' : status === 'stopping' ? 'Finishing transcript…' : isRecording ? 'Stop recording' : 'Start transcribing'}
            </button>
            {error ? <p className="error-message" role="alert">{error}</p> : null}
          </div>

          <div className="model-note">
            <span>Speech-to-text</span>
            <p>Raw audio streams securely through the local server. Interim captions update about every 500 milliseconds.</p>
          </div>
        </section>

        <section className="transcript-panel" aria-labelledby="transcript-title">
          <div className="transcript-toolbar">
            <div>
              <p className="eyebrow">Live document</p>
              <h2 id="transcript-title">Transcript</h2>
            </div>
            <div className="toolbar-actions">
              <button onClick={copyTranscript} disabled={!transcript} aria-label="Copy transcript">
                {copied ? <Check size={17} /> : <Clipboard size={17} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
              <button onClick={downloadTranscript} disabled={!transcript} aria-label="Download transcript">
                <Download size={17} /><span>Export</span>
              </button>
              <button className="danger-action" onClick={clearTranscript} disabled={!transcript && !liveText} aria-label="Clear transcript">
                <Trash2 size={17} />
              </button>
            </div>
          </div>

          <div className="transcript-body" aria-live="polite">
            {entries.length === 0 && !liveText ? (
              <div className="empty-state">
                <div className="empty-glyph" aria-hidden="true"><span /><span /><span /><span /><span /></div>
                <h3>Your transcript will appear here.</h3>
                <p>Choose an audio source and start transcribing. Interim words appear as soon as speech is detected.</p>
              </div>
            ) : (
              <div className="transcript-lines">
                {entries.map((entry) => (
                  <article key={entry.id}>
                    <time>{entry.time}</time>
                    <p>{entry.text}</p>
                  </article>
                ))}
                {liveText ? (
                  <article className="live-line">
                    <time>{formatDuration(seconds)}</time>
                    <p>{liveText}<span className="cursor" /></p>
                  </article>
                ) : null}
                {isRecording && !liveText ? (
                  <div className="listening"><span /><span /><span /> Waiting for speech</div>
                ) : null}
              </div>
            )}
          </div>

          <footer className="transcript-footer">
            <span>{entries.length} {entries.length === 1 ? 'passage' : 'passages'}</span>
            <span>Local transcription</span>
          </footer>
        </section>
      </main>
    </div>
  )
}

export default App
