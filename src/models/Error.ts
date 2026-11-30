import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { USER_MESSAGES } from '~/constants/messages'

export interface ErrorsType {
  [key: string]: {
    msg: string
    [key: string]: any
  }
}

export class ErrorWithStatus extends Error {
  status: number
  code?: string

  constructor({ message, status, code }: { message: string; status: number; code?: string }) {
    super(message)
    this.status = status
    this.code = code
    this.name = 'ErrorWithStatus'
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

export class EntityError extends ErrorWithStatus {
  errors: ErrorsType
  constructor({
    message = USER_MESSAGES.INVALID_FIELD,
    errors
  }: {
    message?: string
    status?: number
    errors: ErrorsType
  }) {
    super({ message, status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY })
    this.name = 'EntityError'
    this.errors = errors
  }
}
