import app from '../server.mjs';

export default async function handler(request, response) {
  await app.ready();
  app.server.emit('request', request, response);
}
