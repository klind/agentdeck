// Where the server lives. In a production build (`npm start`) the server also
// serves this app, so same-origin URLs work on whatever port it runs on. In
// dev (`npm run dev`) Vite serves the app on :5173 and the server is on :4000.
// VITE_API_URL / VITE_WS_URL in .env override both.
const env = import.meta.env;

export const API: string =
  (env.VITE_API_URL as string | undefined) ?? (env.PROD ? "" : "http://localhost:4000");

export const WS_URL: string =
  (env.VITE_WS_URL as string | undefined) ??
  (env.PROD
    ? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`
    : "ws://localhost:4000/ws");
