import { GlobalLogger, LoggerContext } from './global-logger.service';

export class Logger {
  private static globalLogger = new GlobalLogger();
  private context: LoggerContext;

  constructor(source: string) {
    this.context = { source };
  }

  // These can be passed on by themselves, like in .catch(logger.error)

  readonly verbose = (...args: any[]) => {
    Logger.globalLogger.verbose(args, this.context);
  };

  readonly debug = (...args: any[]) => {
    Logger.globalLogger.debug(args, this.context);
  };

  readonly log = (...args: any[]) => {
    Logger.globalLogger.log(args, this.context);
  };

  readonly warn = (...args: any[]) => {
    Logger.globalLogger.warn(args, this.context);
  };

  readonly error = (...args: any[]) => {
    Logger.globalLogger.error(args, this.context);
  };
}
