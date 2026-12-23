/** Something the caller can put right, with the status to answer and a message meant for them. */
export class Problem extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
