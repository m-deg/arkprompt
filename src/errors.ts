/** A request the person can correct. The message is safe to show. */
export class UserError extends Error {
    public readonly status: number;

    public constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}
