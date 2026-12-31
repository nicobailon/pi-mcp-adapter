/** Resolve and periodically refresh one command-backed bearer token. */
export declare class BearerCommandResolver {
    #private;
    /** `cwd` is the Pi session directory the command runs in. */
    constructor(command: string, context: string, ttlMs?: number, cwd?: string);
    resolve(signal?: AbortSignal): Promise<string>;
}
