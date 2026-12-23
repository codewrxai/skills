'use strict';

const net = require('node:net');
const tls = require('node:tls');
const { StringDecoder } = require('node:string_decoder');
const { pipeline } = require('node:stream/promises');

/** Reply codes this client acts on (RFC 959, RFC 4217). */
const REPLY = Object.freeze({
  serviceReadySoon: 120,
  serviceClosing: 421,
  cannotOpenDataConnection: 425,
  transferAborted: 426,
  dataProtectionRequired: 522,
});

/** Longest server text quoted in a message, in characters. */
const MAX_QUOTED_REPLY_LENGTH = 300;

/** A reply longer than this many characters is not an FTP reply. */
const MAX_REPLY_LENGTH = 1024 * 1024;

/** How long a failed transfer waits for the server to say why, in milliseconds. */
const EXPLANATION_WAIT_MS = 2000;

/** How long QUIT may take before the connection is simply closed, in milliseconds. */
const QUIT_WAIT_MS = 1000;

/** Idle time before the control connection sends keep-alive packets, in milliseconds. */
const KEEP_ALIVE_DELAY_MS = 15000;

/**
 * One complete server reply.
 * @typedef {object} FtpReply
 * @property {number} code
 * @property {string[]} lines - Reply text, line by line, without the code.
 */

/**
 * @typedef {object} FtpConnectionOptions
 * @property {string} hostName
 * @property {number} port
 * @property {boolean} secure - Encrypt with explicit TLS before signing in.
 * @property {boolean} passive
 * @property {number} timeoutMilliseconds - Limit for every single wait, not for a whole transfer.
 * @property {boolean} allowInvalidCertificate
 * @property {string} [maximumTlsVersion] - e.g. 'TLSv1.2'; the newest supported version when absent.
 */

/**
 * A place to get the data socket of one transfer from.
 * @typedef {object} DataChannel
 * @property {() => Promise<net.Socket>} waitForSocket
 * @property {() => void} close
 */

/** The server answered, and the answer was a refusal. */
class FtpReplyError extends Error {
  /** @param {FtpReply} reply */
  constructor(reply) {
    super(`The FTP server answered "${describeReply(reply)}".`);
    this.name = 'FtpReplyError';
    this.code = reply.code;
    this.replyText = reply.lines.join(' ');
    /** True when the server refused or lost the data connection itself, rather than the request. */
    this.dataConnectionFailed = false;
  }
}

/** The connection broke, closed or went silent. Trying again on a new connection can help. */
class FtpConnectionError extends Error {
  /**
   * @param {string} message
   * @param {{ isTimeout?: boolean }} [options] - isTimeout: the other side stayed silent until a wait ran out.
   */
  constructor(message, { isTimeout = false } = {}) {
    super(message);
    this.name = 'FtpConnectionError';
    /** True when only the data connection failed. */
    this.dataConnectionFailed = false;
    /** True when the other side stayed silent, so every further attempt may cost another full wait. */
    this.isTimeout = isTimeout;
  }
}

/** The file being uploaded could not be read from this computer. A new connection does not help. */
class LocalFileError extends Error {
  /** @param {Error} cause - What the file system reported. */
  constructor(cause) {
    super(`the local file could not be read (${cause.code || cause.message}).`, { cause });
    this.name = 'LocalFileError';
  }
}

/**
 * One FTP control connection and the data connections it opens.
 * Commands run one at a time. After any broken transfer the connection is closed, because its replies can no longer be
 * matched to commands; check `isUsable` and open a new one.
 */
class FtpConnection {
  /** @type {FtpConnectionOptions} */
  #options;
  /** @type {net.Socket|null} The plain socket, or the TLS socket once encrypted. */
  #controlSocket = null;
  /** @type {Set<net.Socket|net.Server>} Everything to close when the connection ends. */
  #openHandles = new Set();
  #decoder = new StringDecoder('utf8');
  #unparsedText = '';
  /** @type {FtpReply|null} A multi-line reply still being received. */
  #partialReply = null;
  /** @type {FtpReply[]} */
  #receivedReplies = [];
  /** @type {{ resolve: (reply: FtpReply) => void, reject: (error: Error) => void }|null} */
  #replyWaiter = null;
  /** @type {Error|null} Why the connection ended. */
  #failure = null;
  /** @type {Buffer|null} Newest TLS session of the control connection; TLS 1.3 delivers it after the handshake. */
  #latestSession = null;
  #isExtendedPassiveRefused = false;
  /** @type {'A'|'I'|null} */
  #transferType = null;

  /** @param {FtpConnectionOptions} options */
  constructor(options) {
    this.#options = { ...options, hostName: options.hostName.replace(/^\[|\]$/g, '') };
  }

  /** @returns {boolean} False once the connection ended for any reason. */
  get isUsable() {
    return this.#controlSocket !== null && this.#failure === null;
  }

  /**
   * Connects, encrypts when asked to, and signs in.
   * @param {import('../types').FtpCredentials} credentials
   * @returns {Promise<void>}
   * @throws {Error} When the server is unreachable, untrusted, refuses encryption or refuses the login.
   */
  async open(credentials) {
    try {
      await this.#connectControlSocket();
      await this.#readGreeting();
      if (this.#options.secure) await this.#encryptControlConnection();
      await this.#signIn(credentials);
      await this.#chooseUtf8Names();
    } catch (error) {
      this.destroy(error);
      throw error;
    }
  }

  /**
   * Sends one command and returns the server's next reply, whatever its code.
   * @param {string} commandText
   * @returns {Promise<FtpReply>}
   * @throws {FtpConnectionError} When the connection is lost or the server stays silent.
   */
  async sendCommand(commandText) {
    // A line break would start a second command, so a file name could make the server do anything.
    if (/[\r\n\0]/.test(commandText)) {
      throw new Error('A name with a line break cannot be sent to an FTP server.');
    }
    if (this.#failure !== null) throw this.#failure;
    if (this.#receivedReplies.length > 0) {
      const outOfStepError = new FtpConnectionError('The FTP server sent a reply nobody asked for.');
      this.destroy(outOfStepError);
      throw outOfStepError;
    }
    this.#controlSocket.write(`${commandText}\r\n`);
    return this.#readReply();
  }

  /**
   * Sends one command that must succeed.
   * @param {string} commandText
   * @returns {Promise<FtpReply>} A reply with a code from 200 to 399.
   * @throws {FtpReplyError} When the server refuses.
   */
  async requestCommand(commandText) {
    const reply = await this.sendCommand(commandText);
    if (!isPositive(reply)) throw new FtpReplyError(reply);
    return reply;
  }

  /**
   * Selects how files travel. Does nothing when the type is already selected.
   * @param {'A'|'I'} transferType - 'A' for ASCII, 'I' for binary.
   * @returns {Promise<void>}
   */
  async selectTransferType(transferType) {
    if (this.#transferType === transferType) return;
    await this.requestCommand(`TYPE ${transferType}`);
    this.#transferType = transferType;
  }

  /**
   * Runs a command that sends data back, such as RETR or MLSD.
   * @param {string} commandText
   * @returns {Promise<Buffer>} Everything received.
   */
  async download(commandText) {
    /** @type {Buffer[]} */
    const chunks = [];
    await this.#transfer(commandText, async (dataSocket) => {
      for await (const chunk of dataSocket) chunks.push(chunk);
    });
    return Buffer.concat(chunks);
  }

  /**
   * Runs a command that takes data, such as STOR. Resolves once the server confirmed the whole transfer.
   * @param {string} commandText
   * @param {import('node:stream').Readable} source - Read only once the data connection is open. Destroyed when the
   * transfer fails.
   * @param {...import('node:stream').Transform} converters - Change the data on its way to the server.
   * @returns {Promise<void>}
   * @throws {LocalFileError} When `source` failed with one; the server's answer to the cut file is not awaited.
   */
  async upload(commandText, source, ...converters) {
    try {
      await this.#transfer(commandText, async (dataSocket) => {
        // TLS 1.3 servers send session tickets here. Closing with them unread resets the connection and loses data.
        dataSocket.resume();
        await pipeline(source, ...converters, dataSocket);
      });
    } finally {
      source.destroy();
    }
  }

  /**
   * Says goodbye and closes. Never throws.
   * @returns {Promise<void>}
   */
  async close() {
    if (this.isUsable) {
      const farewell = this.sendCommand('QUIT');
      await settleWithin(farewell, QUIT_WAIT_MS);
    }
    this.destroy(new FtpConnectionError('The FTP connection is closed.'));
  }

  /**
   * Closes every socket at once; anything still waiting fails with `reason`.
   * @param {Error} reason
   */
  destroy(reason) {
    if (this.#failure === null) this.#failure = reason;
    for (const handle of this.#openHandles) closeHandle(handle);
    this.#openHandles.clear();
    const waiter = this.#replyWaiter;
    this.#replyWaiter = null;
    if (waiter !== null) waiter.reject(this.#failure);
  }

  /** @returns {Promise<void>} */
  async #connectControlSocket() {
    const { hostName, port } = this.#options;
    const socket = await this.#connectSocket(hostName, port, `the FTP server ${hostName}:${port}`);
    socket.setKeepAlive(true, KEEP_ALIVE_DELAY_MS);
    this.#useControlSocket(socket);
  }

  /** @param {net.Socket} socket */
  #useControlSocket(socket) {
    this.#controlSocket = socket;
    /** @type {Error|null} */
    let socketError = null;
    socket.on('data', (chunk) => this.#receive(chunk));
    socket.once('error', (error) => { socketError = error; });
    socket.once('close', () => {
      const isTimeout = socketError !== null && isTimeoutError(socketError);
      this.destroy(new FtpConnectionError('The FTP server closed the connection.', { isTimeout }));
    });
  }

  /**
   * @param {string} hostName
   * @param {number} port
   * @param {string} description - Names the other side in an error.
   * @returns {Promise<net.Socket>}
   */
  async #connectSocket(hostName, port, description) {
    const socket = net.connect({ host: hostName, port });
    this.#track(socket);
    try {
      await waitForEvent(socket, 'connect', this.#options.timeoutMilliseconds);
    } catch (error) {
      socket.destroy();
      throw new FtpConnectionError(`Could not connect to ${description} (${error.code || error.message}).`, {
        isTimeout: isTimeoutError(error),
      });
    }
    return socket;
  }

  /** @returns {Promise<void>} */
  async #readGreeting() {
    let greeting = await this.#readReply();
    if (greeting.code === REPLY.serviceReadySoon) greeting = await this.#readReply();
    if (!isPositive(greeting)) throw new FtpReplyError(greeting);
  }

  /**
   * Turns on TLS and asks for encrypted data connections. Never continues unencrypted.
   * @returns {Promise<void>}
   */
  async #encryptControlConnection() {
    const authReply = await this.sendCommand('AUTH TLS');
    if (!isPositive(authReply)) {
      throw new Error(`The FTP server refused encryption: "${describeReply(authReply)}". No login was sent. `
        + 'Use --no-secure only if you accept that the password and files travel unencrypted.');
    }
    const plainSocket = this.#controlSocket;
    plainSocket.removeAllListeners('data');
    // Text that arrives between the reply and the handshake was not protected; somebody may have added it.
    if (this.#unparsedText !== '' || this.#receivedReplies.length > 0) {
      throw new Error('The FTP server sent unencrypted text after agreeing to encrypt. Stopped for safety.');
    }
    const secureSocket = await this.#startTls(plainSocket, null, (session) => { this.#latestSession = session; });
    this.#useControlSocket(secureSocket);
    await this.requestCommand('PBSZ 0');
    await this.requestCommand('PROT P');
  }

  /**
   * @param {import('../types').FtpCredentials} credentials
   * @returns {Promise<void>}
   */
  async #signIn({ username, password }) {
    if (/[\r\n\0]/.test(username + password)) throw new Error('The FTP login contains a line break.');
    let reply = await this.sendCommand(`USER ${username}`);
    if (reply.code === 331) reply = await this.sendCommand(`PASS ${password}`);
    if (reply.code >= 200 && reply.code < 300) return;
    throw new Error(`The FTP server refused the login: "${describeReply(reply)}".`);
  }

  /** Switches file names to UTF-8 on servers that need to be told. @returns {Promise<void>} */
  async #chooseUtf8Names() {
    const features = await this.sendCommand('FEAT');
    const offersUtf8 = features.lines.some((line) => /^\s*UTF-?8\b/i.test(line));
    if (offersUtf8) await this.sendCommand('OPTS UTF8 ON');
  }

  /**
   * Wraps a connected socket in TLS, with this side as the TLS client, and checks the certificate.
   * @param {net.Socket} plainSocket
   * @param {Buffer|null} session - A session to resume.
   * @param {(session: Buffer) => void} [onSession] - Receives every session the server offers.
   * @returns {Promise<tls.TLSSocket>}
   */
  async #startTls(plainSocket, session, onSession) {
    const { hostName, allowInvalidCertificate, maximumTlsVersion, timeoutMilliseconds } = this.#options;
    const secureSocket = tls.connect({
      socket: plainSocket,
      host: hostName,
      // Server names are for DNS names only; TLS forbids an IP address there.
      ...(net.isIP(hostName) === 0 ? { servername: hostName } : {}),
      ...(session === null ? {} : { session }),
      ...(maximumTlsVersion === undefined ? {} : { maxVersion: maximumTlsVersion }),
      rejectUnauthorized: !allowInvalidCertificate,
    });
    this.#track(secureSocket);
    if (onSession !== undefined) secureSocket.on('session', onSession);
    try {
      await waitForEvent(secureSocket, 'secureConnect', timeoutMilliseconds);
    } catch (error) {
      secureSocket.destroy();
      throw this.#describeTlsFailure(secureSocket, error);
    }
    return secureSocket;
  }

  /**
   * @param {tls.TLSSocket} secureSocket
   * @param {Error} error
   * @returns {Error}
   */
  #describeTlsFailure(secureSocket, error) {
    // Newer Node versions add advice about their own options after a semicolon.
    const reason = error.message.split(';')[0];
    if (secureSocket.authorizationError) {
      return new Error(`The certificate of the FTP server ${this.#options.hostName} is not trusted (${reason}). `
        + 'If you know this server and accept its certificate, add --allow-invalid-certificate.');
    }
    return new FtpConnectionError(`The encrypted connection to the FTP server failed (${reason}).`, {
      isTimeout: isTimeoutError(error),
    });
  }

  /**
   * Runs one command with a data connection.
   * @param {string} commandText
   * @param {(dataSocket: net.Socket) => Promise<void>} exchangeData
   * @returns {Promise<void>}
   */
  async #transfer(commandText, exchangeData) {
    const dataChannel = await this.#openDataChannel();
    try {
      const firstReply = await this.sendCommand(commandText);
      if (firstReply.code >= 200) throw new FtpReplyError(firstReply);
      await this.#completeTransfer(dataChannel, exchangeData);
    } finally {
      dataChannel.close();
    }
  }

  /**
   * Waits for both halves of a transfer: the data connection, and the server's word that everything arrived.
   * @param {DataChannel} dataChannel
   * @param {(dataSocket: net.Socket) => Promise<void>} exchangeData
   * @returns {Promise<void>}
   */
  async #completeTransfer(dataChannel, exchangeData) {
    const confirmation = this.#readReply(null).then((reply) => {
      if (!isPositive(reply)) throw new FtpReplyError(reply);
    });
    const exchange = this.#exchangeOverChannel(dataChannel, exchangeData);
    // Either one may fail while the other is awaited; both outcomes are handled below.
    confirmation.catch(() => {});
    exchange.catch(() => {});
    try {
      // A refusal in the middle of a file ends the transfer at once.
      await Promise.race([exchange, confirmation.then(() => exchange)]);
      await rejectAfter(confirmation, this.#options.timeoutMilliseconds,
        'The FTP server did not confirm the transfer in time.');
    } catch (error) {
      throw await this.#explainTransferFailure(error, confirmation);
    }
  }

  /**
   * Prefers the server's own explanation over a broken socket, and closes a connection that is out of step.
   * @param {Error} error
   * @param {Promise<void>} confirmation
   * @returns {Promise<Error>}
   */
  async #explainTransferFailure(error, confirmation) {
    if (error instanceof LocalFileError) {
      this.destroy(error);
      return error;
    }
    let explainedError = error;
    if (!(error instanceof FtpReplyError)) {
      const explanationWait = Math.min(EXPLANATION_WAIT_MS, this.#options.timeoutMilliseconds);
      const serverError = await settleWithin(confirmation, explanationWait);
      if (serverError instanceof FtpReplyError) explainedError = serverError;
    }
    if (explainedError instanceof FtpReplyError) {
      explainedError.dataConnectionFailed = isDataConnectionRefusal(explainedError);
      return explainedError;
    }
    const failure = this.#failure ?? toConnectionError(explainedError);
    if (failure instanceof FtpConnectionError) failure.dataConnectionFailed = true;
    this.destroy(failure);
    return failure;
  }

  /**
   * @param {DataChannel} dataChannel
   * @param {(dataSocket: net.Socket) => Promise<void>} exchangeData
   * @returns {Promise<void>} Resolves when the data connection is closed.
   */
  async #exchangeOverChannel(dataChannel, exchangeData) {
    const { secure, timeoutMilliseconds } = this.#options;
    const plainSocket = await dataChannel.waitForSocket();
    const dataSocket = secure ? await this.#startTls(plainSocket, this.#currentSession()) : plainSocket;
    dataSocket.setTimeout(timeoutMilliseconds, () => {
      dataSocket.destroy(new FtpConnectionError('The FTP data connection went silent.', { isTimeout: true }));
    });
    const closed = new Promise((resolve) => { dataSocket.once('close', resolve); });
    await exchangeData(dataSocket);
    await closed;
  }

  /** @returns {Buffer|null} The control connection's session, which many servers require data connections to reuse. */
  #currentSession() {
    return this.#latestSession ?? this.#controlSocket.getSession() ?? null;
  }

  /** @returns {Promise<DataChannel>} */
  #openDataChannel() {
    return this.#options.passive ? this.#openPassiveChannel() : this.#openActiveChannel();
  }

  /**
   * The server listens. Its address is ignored in favour of the control connection's host: servers behind a router
   * report an unreachable one, and a hostile one could point elsewhere.
   * @returns {Promise<DataChannel>}
   */
  async #openPassiveChannel() {
    const port = await this.#requestPassivePort();
    const description = `the FTP server's data port ${port}`;
    let socket;
    try {
      socket = await this.#connectSocket(this.#controlSocket.remoteAddress, port, description);
    } catch (error) {
      throw this.#failure ?? new FtpConnectionError(`${error.message} If a firewall blocks it, try --active.`, {
        isTimeout: isTimeoutError(error),
      });
    }
    return { waitForSocket: async () => socket, close: () => this.#release(socket) };
  }

  /** @returns {Promise<number>} */
  async #requestPassivePort() {
    if (!this.#isExtendedPassiveRefused) {
      const extendedReply = await this.sendCommand('EPSV');
      const extendedMatch = /\(([!-~])\1\1(\d+)\1\)/.exec(extendedReply.lines.join(' '));
      if (isPositive(extendedReply) && extendedMatch !== null) return Number(extendedMatch[2]);
      this.#isExtendedPassiveRefused = true;
    }
    const reply = await this.requestCommand('PASV');
    const match = /\d+,\d+,\d+,\d+,(\d+),(\d+)/.exec(reply.lines.join(' '));
    if (match === null) throw new FtpReplyError(reply);
    return Number(match[1]) * 256 + Number(match[2]);
  }

  /**
   * This computer listens and the server connects back.
   * @returns {Promise<DataChannel>}
   */
  async #openActiveChannel() {
    const { timeoutMilliseconds } = this.#options;
    const localAddress = withoutZone(this.#controlSocket.localAddress);
    const serverAddress = this.#controlSocket.remoteAddress;
    const listener = net.createServer();
    this.#track(listener);
    /** @type {net.Socket|null} */
    let acceptedSocket = null;
    const accepted = new Promise((resolve, reject) => {
      listener.on('connection', (socket) => {
        this.#track(socket);
        // Anyone can reach an open port; only the server may have the files.
        if (acceptedSocket !== null || socket.remoteAddress !== serverAddress) {
          this.#release(socket);
          return;
        }
        acceptedSocket = socket;
        resolve(socket);
      });
      listener.once('close', () => reject(new FtpConnectionError('The FTP server opened no data connection.')));
    });
    accepted.catch(() => {});
    const close = () => {
      this.#release(listener);
      if (acceptedSocket !== null) this.#release(acceptedSocket);
    };
    try {
      listener.listen({ host: this.#controlSocket.localAddress, port: 0 });
      await waitForEvent(listener, 'listening', timeoutMilliseconds);
      await this.requestCommand(activeModeCommand(localAddress, listener.address().port));
    } catch (error) {
      close();
      throw error;
    }
    const waitForSocket = () => rejectAfter(accepted, timeoutMilliseconds,
      'The FTP server did not connect back in time. If a firewall blocks it, try --passive.');
    return { waitForSocket, close };
  }

  /**
   * Remembers a socket or listener so that ending the connection closes it, and keeps its late errors from crashing
   * the process; every wait reports errors on its own.
   * @param {net.Socket|net.Server} handle
   */
  #track(handle) {
    this.#openHandles.add(handle);
    handle.on('error', () => {});
    handle.once('close', () => this.#openHandles.delete(handle));
    if (this.#failure !== null) closeHandle(handle);
  }

  /** @param {net.Socket|net.Server} handle */
  #release(handle) {
    this.#openHandles.delete(handle);
    closeHandle(handle);
  }

  /**
   * @param {number|null} [timeoutMilliseconds] - null waits until the connection ends; the caller limits the wait.
   * @returns {Promise<FtpReply>}
   */
  #readReply(timeoutMilliseconds = this.#options.timeoutMilliseconds) {
    if (this.#receivedReplies.length > 0) return Promise.resolve(this.#receivedReplies.shift());
    if (this.#failure !== null) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      let timer;
      if (timeoutMilliseconds !== null) {
        const seconds = timeoutMilliseconds / 1000;
        timer = setTimeout(() => {
          this.destroy(new FtpConnectionError(`The FTP server did not answer within ${seconds} seconds.`, {
            isTimeout: true,
          }));
        }, timeoutMilliseconds);
      }
      this.#replyWaiter = {
        resolve: (reply) => { clearTimeout(timer); resolve(reply); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
    });
  }

  /** @param {Buffer} chunk */
  #receive(chunk) {
    this.#unparsedText += this.#decoder.write(chunk);
    const lines = this.#unparsedText.split('\n');
    this.#unparsedText = lines.pop();
    for (const line of lines) this.#receiveLine(line.replace(/\r$/, ''));
    if (this.#unparsedText.length > MAX_REPLY_LENGTH) {
      this.destroy(new FtpConnectionError('The server does not speak FTP.'));
    }
  }

  /** @param {string} line */
  #receiveLine(line) {
    if (this.#partialReply !== null) {
      const endMarker = `${this.#partialReply.code} `;
      const isLastLine = line.startsWith(endMarker);
      this.#partialReply.lines.push(isLastLine ? line.slice(endMarker.length) : line);
      if (isLastLine) this.#deliverReply(this.#partialReply);
      return;
    }
    const match = /^(\d{3})([ -]?)(.*)$/.exec(line);
    if (match === null) {
      if (line.trim() !== '') this.destroy(new FtpConnectionError('The server does not speak FTP.'));
      return;
    }
    const reply = { code: Number(match[1]), lines: [match[3]] };
    if (match[2] === '-') this.#partialReply = reply;
    else this.#deliverReply(reply);
  }

  /** @param {FtpReply} reply */
  #deliverReply(reply) {
    this.#partialReply = null;
    if (reply.code === REPLY.serviceClosing) {
      this.destroy(new FtpConnectionError(`The FTP server ended the connection: "${describeReply(reply)}".`));
      return;
    }
    const waiter = this.#replyWaiter;
    this.#replyWaiter = null;
    if (waiter !== null) waiter.resolve(reply);
    else this.#receivedReplies.push(reply);
  }
}

/**
 * @param {FtpReply} reply
 * @returns {boolean} True for success and "go on" replies.
 */
function isPositive(reply) {
  return reply.code >= 200 && reply.code < 400;
}

/**
 * @param {FtpReplyError} error
 * @returns {boolean} True when the server objects to the data connection, for example to a TLS session not reused.
 */
function isDataConnectionRefusal(error) {
  const dataConnectionCodes = [
    REPLY.cannotOpenDataConnection, REPLY.transferAborted, REPLY.dataProtectionRequired,
  ];
  return dataConnectionCodes.includes(error.code) || /\b(TLS|SSL)\b/i.test(error.replyText);
}

/**
 * Formats a reply for a message: one line, no terminal control characters, limited length.
 * @param {FtpReply} reply
 * @returns {string}
 */
function describeReply(reply) {
  const text = reply.lines.join(' ').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const shortText = text.length > MAX_QUOTED_REPLY_LENGTH ? `${text.slice(0, MAX_QUOTED_REPLY_LENGTH)}…` : text;
  return `${reply.code} ${shortText}`.trim();
}

/**
 * @param {string} localAddress
 * @param {number} port
 * @returns {string} EPRT for IPv6, PORT for IPv4.
 */
function activeModeCommand(localAddress, port) {
  if (net.isIPv6(localAddress)) return `EPRT |2|${localAddress}|${port}|`;
  return `PORT ${localAddress.replace(/\./g, ',')},${Math.floor(port / 256)},${port % 256}`;
}

/**
 * @param {string} address
 * @returns {string} The address without an IPv6 zone such as '%en0', which means nothing to the server.
 */
function withoutZone(address) {
  return address.split('%')[0];
}

/**
 * @param {Error} error
 * @returns {Error} Socket failures as an FtpConnectionError; other errors unchanged.
 */
function toConnectionError(error) {
  const isSocketFailure = error.code === 'ERR_STREAM_PREMATURE_CLOSE' || error.syscall === 'read'
    || error.syscall === 'write' || error.code === 'ECONNRESET' || error.code === 'EPIPE';
  if (!isSocketFailure) return error;
  return new FtpConnectionError(`The FTP data connection broke (${error.code}).`, { isTimeout: isTimeoutError(error) });
}

/**
 * @param {Error} error
 * @returns {boolean} True when a wait ran out: one of this client's own, or one of the operating system's.
 */
function isTimeoutError(error) {
  return error.isTimeout === true || error.code === 'ETIMEDOUT';
}

/** @param {net.Socket|net.Server} handle */
function closeHandle(handle) {
  if (handle instanceof net.Server) handle.close();
  else handle.destroy();
}

/**
 * @param {net.Socket|net.Server} emitter
 * @param {string} eventName
 * @param {number} timeoutMilliseconds
 * @returns {Promise<void>} Rejects on an error, on an early close, and after the timeout.
 */
function waitForEvent(emitter, eventName, timeoutMilliseconds) {
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      clearTimeout(timer);
      emitter.removeListener(eventName, onEvent);
      emitter.removeListener('error', onError);
      emitter.removeListener('close', onClose);
      settle(value);
    };
    const onEvent = () => finish(resolve);
    const onError = (error) => finish(reject, error);
    const onClose = () => finish(reject, new Error('the connection was closed'));
    const onTimeout = () => finish(reject, new FtpConnectionError('no answer in time', { isTimeout: true }));
    const timer = setTimeout(onTimeout, timeoutMilliseconds);
    emitter.once(eventName, onEvent);
    emitter.once('error', onError);
    emitter.once('close', onClose);
  });
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMilliseconds
 * @param {string} timeoutMessage
 * @returns {Promise<T>}
 */
function rejectAfter(promise, timeoutMilliseconds, timeoutMessage) {
  return new Promise((resolve, reject) => {
    const onTimeout = () => reject(new FtpConnectionError(timeoutMessage, { isTimeout: true }));
    const timer = setTimeout(onTimeout, timeoutMilliseconds);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Waits for a promise for a limited time without throwing.
 * @param {Promise<unknown>} promise
 * @param {number} timeoutMilliseconds
 * @returns {Promise<Error|null>} The promise's error, or null when it succeeded or is still pending.
 */
function settleWithin(promise, timeoutMilliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMilliseconds);
    promise.then(() => resolve(null), resolve).finally(() => clearTimeout(timer));
  });
}

module.exports = { FtpConnection, FtpConnectionError, FtpReplyError, LocalFileError };
