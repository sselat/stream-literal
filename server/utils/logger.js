/**
 * Stream Literal - Utilitário de Logs com Data e Hora Local (DD/MM HH:MM:SS)
 * Padroniza todos os registros exibidos no terminal/CMD do servidor.
 */

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const day = pad(date.getDate());
  const month = pad(date.getMonth() + 1);
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `${day}/${month} ${hours}:${minutes}:${seconds}`;
}

function prefixArgs(args) {
  const stamp = `[${formatTimestamp()}]`;
  if (args.length === 0) return [stamp];

  const [first, ...rest] = args;
  if (typeof first === 'string') {
    // Mantém quebras de linha iniciais antes do timestamp para não quebrar o layout dos banners
    const leadingNewlinesMatch = first.match(/^(\r?\n)+/);
    if (leadingNewlinesMatch) {
      const leading = leadingNewlinesMatch[0];
      const remainder = first.slice(leading.length);
      return [`${leading}${stamp} ${remainder}`, ...rest];
    }
    return [`${stamp} ${first}`, ...rest];
  }

  return [stamp, first, ...rest];
}

function setupTimestampedConsole() {
  if (global.__STREAM_LITERAL_LOGGER_READY__) return;
  global.__STREAM_LITERAL_LOGGER_READY__ = true;

  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.log = (...args) => origLog(...prefixArgs(args));
  console.warn = (...args) => origWarn(...prefixArgs(args));
  console.error = (...args) => origError(...prefixArgs(args));
}

module.exports = {
  formatTimestamp,
  setupTimestampedConsole
};
