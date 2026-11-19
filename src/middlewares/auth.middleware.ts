import { NextFunction, Request, Response } from 'express'
import { TokenType, UserRole } from '~/constants/enum'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { AUTH_MESSAGES } from '~/constants/messages'
import { ErrorWithStatus } from '~/models/Error'
import { usersServices } from '~/services/users.services'
import { verifyToken } from '~/utils/jwt'

export const protect = (roles: UserRole[]) => async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.headers['authorization']

  let token
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1]
  } else {
    return next(
      new ErrorWithStatus({
        message: AUTH_MESSAGES.ACCESS_TOKEN_NOT_EMPTY,
        status: HTTP_STATUS_CODE.UNAUTHORIZED
      })
    )
  }

  try {
    const decoded = await verifyToken(token)
    // Registration historically issued untyped JWTs; preserve those until an
    // explicit migration, but never accept a typed refresh/other token here.
    if (decoded.token_type !== undefined && decoded.token_type !== TokenType.AccessToken) {
      throw new Error('Invalid token type')
    }

    req.decoded_authorization = decoded

    const user = await usersServices.getUserById(decoded.user_id)

    if (!user) {
      return next(
        new ErrorWithStatus({
          message: AUTH_MESSAGES.INSUFFICIENT_PRIVILEGES,
          status: HTTP_STATUS_CODE.UNAUTHORIZED
        })
      )
    }

    // Kiểm tra quyền hạn (nếu roles được cung cấp)
    if (roles.length && !roles.includes(user.role)) {
      return next(
        new ErrorWithStatus({
          message: AUTH_MESSAGES.INSUFFICIENT_PRIVILEGES,
          status: HTTP_STATUS_CODE.FORBIDDEN
        })
      )
    }

    next()
  } catch {
    next(
      new ErrorWithStatus({
        message: AUTH_MESSAGES.INSUFFICIENT_PRIVILEGES,
        status: HTTP_STATUS_CODE.UNAUTHORIZED
      })
    )
  }
}
