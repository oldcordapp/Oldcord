/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-explicit-any */
export class ApiError extends Error {
    public status: number;
    public msg: {
        status: number;
        message: any;
    };

    constructor(message: {
        status: number;
        message: any;
    }, status = 500) {
        super("Error " + status.toString());
        
        this.message = message.message;
        this.msg = message; 
        this.status = status;

        Object.setPrototypeOf(this, new.target.prototype);
    }
}