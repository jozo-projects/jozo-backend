import jwt, { type SignOptions } from 'jsonwebtoken'
import { JwtPayload } from '~/models/schemas/JWT.schema'
import { isAuthSessionActive } from '~/services/authSession.service'
import { TokenType } from '~/constants/enum'

export const signToken = ({
  payload,
  privateKey = process.env.JWT_SECRET as string,
  options
}: {
  payload: string | Buffer | object
  privateKey?: string
  options: SignOptions
}) => {
  return new Promise((resovle, reject) => {
    return jwt.sign(payload, privateKey, options, (err, token) => {
      if (err) {
        reject(err)
      } else {
        resovle(token)
      }
    })
  })
}

export const verifyToken = async <T extends object = JwtPayload>(token: string): Promise<T> => {
  const decoded = await new Promise<T>((resolve, reject) => {
    return jwt.verify(token, process.env.JWT_SECRET as string, (err, decoded) => {
      if (err) {
        reject(err)
      } else {
        resolve(decoded as T)
      }
    })
  })
  const claims = decoded as { session_id?: unknown; user_id?: unknown; token_type?: unknown }
  if (process.env.AUTH_REQUIRE_SESSION === 'true' && claims.user_id && (claims.token_type === undefined || claims.token_type === TokenType.AccessToken) && claims.session_id === undefined) throw new Error('SESSION_REQUIRED')
  if (claims.session_id !== undefined && !(await isAuthSessionActive(claims.session_id, claims.user_id))) throw new Error('SESSION_REVOKED')
  return decoded
}
