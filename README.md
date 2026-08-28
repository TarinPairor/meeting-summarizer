# Meeting Transcriber

Meeting transcription app. The browser captures microphone or shared computer audio as PCM16 and streams it through a local WebSocket proxy. Interim captions update approximately every 500 ms.

## Setup

1. Create an API key from your provider's console.
2. Copy `.env.example` to `.env` and add the key using this project's variable name:

   ```env
   GROK_API_KEY=your-key-here
   ```

3. Install and run the app:

   ```bash
   npm install
   npm run dev
   ```

Open `http://localhost:5173`. For computer audio, choose a browser tab or screen in the share picker and enable **Share audio**.

## Production

```bash
npm run build
npm start
```

The production server listens at `http://127.0.0.1:8787` by default. Set `PORT` in `.env` to change it.

## Architecture and security

- Browser audio is converted to signed 16-bit PCM and streamed continuously.
- The local server proxies the WebSocket to the upstream speech-to-text service.
- Partial captions are displayed while the speaker is talking; finalized utterances become transcript passages.
- `GROK_API_KEY` is loaded only by the server. `.env` is ignored by Git and the key is never included in the browser bundle.
