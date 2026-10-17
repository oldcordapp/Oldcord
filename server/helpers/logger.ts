import ctx from "../context.ts";

const properties = {
  ignoreDebug: false,
  disabled: false,
  fullErrors: true,
};


const logText = (text: unknown, type: string) => {
  if (properties.disabled || (type == 'debug' && properties.ignoreDebug)) {
    return;
  }

  if (!ctx.config) {
    return;
  }

  ctx.config.debug_logs ??= {
    gateway: true,
    rtc: true,
    media: true,
    udp: true,
    rest: true,
    dispatcher: true,
    mr: true,
    errors: true,
    watchdog: true,
  };

  if (!ctx.config.debug_logs.errors && type === 'error') {
    return;
  }

  if (!ctx.config.debug_logs.dispatcher && type === 'dispatcher') {
    return;
  }

  if (!ctx.config.debug_logs.watchdog && type === 'watchdog') {
    return;
  }

  const restTags = ['oldcord', 'debug', 'emailer'];

  if (!ctx.config.debug_logs.rest && restTags.includes(type.toLowerCase())) {
    return;
  }

  if (type !== 'error') {
    console.log(`[OLDCORDV4] <${type.toUpperCase()}>: ${text as string}`);
    return;
  }

  if (properties.fullErrors) {
    console.error(text);
    return;
  }

  let functionName = '<anonymous>';
  let message = '';

  if (text instanceof Error) {
    message = text.message;
    if (text.stack) {
      const line = text.stack.split('\n')[1]?.trim();
      
      if (line) {
        functionName = line.split(' ')[1] || '<anonymous>';
      }
    }
  } else if (typeof text === 'string') {
    message = text;
  } else {
    message = String(text);
  }

  console.error(`[OLDCORDV4] ERROR @ ${functionName} -> ${message}`);
};

export { logText };
