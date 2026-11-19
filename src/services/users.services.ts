/* eslint-disable @typescript-eslint/no-explicit-any */
import { MembershipTier, TokenType } from '~/constants/enum'
import { USER_MESSAGES } from '~/constants/messages'
import { RegisterRequestBody, UpdateUserRequestBody, GetUsersQuery } from '~/models/requests/User.requests'
import { User } from '~/models/schemas/User.schema'
import { hashPassword, verifyPassword } from '~/utils/crypto'
import { signToken, verifyToken } from '~/utils/jwt'
import databaseService from './database.service'
import { sendResetPasswordEmail, sendWelcomeEmail } from './email.service'
import { upsertAccountFromUser, syncAccountFields } from './account-projection.service'
import { ObjectId } from 'mongodb'
import { ErrorWithStatus } from '~/models/Error'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { isValidMemberEmail } from '~/utils/common'
import jwt from 'jsonwebtoken'
import { createAuthSession, newSessionId } from './authSession.service'

class UsersServices {
  private signAccessToken(userId: string, sessionId: string) {
    return signToken({
      payload: { user_id: userId.toString(), token_type: TokenType.AccessToken, session_id: sessionId },
      options: { expiresIn: process.env.ACCESS_TOKEN_EXPIRES_IN, algorithm: 'HS256' }
    })
  }

  private signRefreshToken(userId: string, sessionId: string) {
    return signToken({
      payload: { user_id: userId.toString(), token_type: TokenType.RefreshToken, session_id: sessionId },
      options: { expiresIn: process.env.REFRESH_TOKEN_EXPIRES_IN, algorithm: 'HS256' }
    })
  }

  private async signAccessTAndRefreshToken(userId: string) {
    const sessionId = newSessionId()
    const tokens = await Promise.all([this.signAccessToken(userId, sessionId), this.signRefreshToken(userId, sessionId)])
    const expirations = tokens.map(token => (jwt.decode(token as string) as jwt.JwtPayload | null)?.exp)
    if (expirations.some(exp => !Number.isSafeInteger(exp))) throw new Error('AUTH_SESSION_EXPIRY_REQUIRED')
    await createAuthSession(sessionId, userId, new Date(Math.max(...(expirations as number[])) * 1000))
    return tokens
  }

  async register(payload: RegisterRequestBody) {
    const normalizedEmail = payload.email?.trim() || undefined
    if (normalizedEmail && !isValidMemberEmail(normalizedEmail)) {
      throw new ErrorWithStatus({
        message: 'Email không đúng định dạng',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
    const result = await databaseService.users.insertOne(
      new User({
        ...payload,
        _id: new ObjectId(),
        username: payload.username,
        email: normalizedEmail,
        date_of_birth: new Date(payload.date_of_birth),
        password: hashPassword(payload.password),
        phone_number: payload.phone_number,
        created_at: new Date(),
        updated_at: new Date(),
        totalPoint: 0,
        availablePoint: 0,
        lifetimePoint: 0,
        tier: MembershipTier.Member
      })
    )

    const user_id = result.insertedId.toString()

    const [access_token, refresh_token] = await this.signAccessTAndRefreshToken(user_id)

    // Gửi welcome email nếu có email
    if (payload.email) {
      try {
        await sendWelcomeEmail(payload.email, payload.name)
      } catch (error) {
        console.error('Error sending welcome email:', error)
        // Không throw error vì register vẫn thành công
      }
    }

    return {
      access_token,
      refresh_token
    }
  }

  async checkEmailExists(email: string) {
    const result = await databaseService.users.findOne({ email })

    return !!result
  }

  async login(userId: string) {
    if (!userId) {
      throw new Error(USER_MESSAGES.USER_NOT_EXISTS)
    }

    const [access_token, refresh_token] = await this.signAccessTAndRefreshToken(userId)

    return { access_token, refresh_token }
  }

  async getUserById(userId: string) {
    const result = await databaseService.users.findOne(
      { _id: new ObjectId(userId) },
      {
        projection: {
          password: 0,
          email_verify_token: 0,
          forgot_password_token: 0,
          verify: 0
        }
      }
    )

    return result
  }

  async getAllUsers() {
    const result = await databaseService.users.find({}).toArray()

    return result
  }

  async getUsers(query: GetUsersQuery) {
    const page = parseInt(query.page || '1')
    const limit = parseInt(query.limit || '10')
    const skip = (page - 1) * limit

    // Build filter
    const filter: any = {}

    if (query.search) {
      filter.$or = [
        { name: { $regex: query.search, $options: 'i' } },
        { full_name: { $regex: query.search, $options: 'i' } },
        { username: { $regex: query.search, $options: 'i' } },
        { email: { $regex: query.search, $options: 'i' } },
        { phone_number: { $regex: query.search, $options: 'i' } }
      ]
    }

    if (query.role) {
      const roles = String(query.role)
        .split(',')
        .map((role) => role.trim())
        .filter(Boolean)

      filter.role = roles.length > 1 ? { $in: roles } : roles[0]
    }

    // Build sort
    const sort: any = {}
    if (query.sort_by) {
      sort[query.sort_by] = query.sort_order === 'desc' ? -1 : 1
    } else {
      sort.created_at = -1 // Default sort by created_at desc
    }

    // Get total count
    const total = await databaseService.users.countDocuments(filter)

    // Get users with pagination
    const users = await databaseService.users
      .find(filter, {
        projection: {
          password: 0,
          email_verify_token: 0,
          forgot_password_token: 0,
          verify: 0
        }
      })
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .toArray()

    return {
      items: users,
      users,
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.ceil(total / limit)
      }
    }
  }

  async updateUser(userId: string, payload: UpdateUserRequestBody) {
    // Check if user exists
    const existingUser = await databaseService.users.findOne({ _id: new ObjectId(userId) })
    if (!existingUser) {
      throw new Error(USER_MESSAGES.USER_NOT_FOUND)
    }

    // Check for duplicate email if email is being updated
    if (payload.email && payload.email !== existingUser.email) {
      const emailExists = await databaseService.users.findOne({
        email: payload.email,
        _id: { $ne: new ObjectId(userId) }
      })
      if (emailExists) {
        throw new Error(USER_MESSAGES.EMAIL_ALREADY_EXISTS)
      }
    }

    // Check for duplicate phone if phone is being updated
    if (payload.phone_number && payload.phone_number !== existingUser.phone_number) {
      const phoneExists = await databaseService.users.findOne({
        phone_number: payload.phone_number,
        _id: { $ne: new ObjectId(userId) }
      })
      if (phoneExists) {
        throw new Error(USER_MESSAGES.PHONE_ALREADY_EXISTS)
      }
    }

    // Prepare update data
    const updateData: any = {
      ...payload,
      updated_at: new Date()
    }

    if (payload.probationStartDate !== undefined) {
      updateData.probationStartDate =
        payload.probationStartDate === null ? null : new Date(payload.probationStartDate as string | Date)
    }
    if (payload.probationEndDate !== undefined) {
      updateData.probationEndDate =
        payload.probationEndDate === null ? null : new Date(payload.probationEndDate as string | Date)
    }
    if (payload.probationHourlyRate !== undefined) {
      updateData.probationHourlyRate = payload.probationHourlyRate
    }
    if (payload.probationHolidayMultiplier !== undefined) {
      updateData.probationHolidayMultiplier = payload.probationHolidayMultiplier
    }

    if (
      updateData.probationStartDate &&
      updateData.probationEndDate &&
      new Date(updateData.probationStartDate).getTime() > new Date(updateData.probationEndDate).getTime()
    ) {
      throw new Error('probationStartDate phải trước hoặc bằng probationEndDate')
    }

    // Convert date_of_birth to Date if provided
    if (payload.date_of_birth) {
      updateData.date_of_birth = new Date(payload.date_of_birth)
    }

    const result = await databaseService.users.updateOne({ _id: new ObjectId(userId) }, { $set: updateData })

    if (result.matchedCount === 0) {
      throw new Error(USER_MESSAGES.USER_NOT_FOUND)
    }

    await upsertAccountFromUser({ ...existingUser, ...updateData, _id: existingUser._id })

    // Return updated user
    return await this.getUserById(userId)
  }

  async deleteUser(userId: string) {
    const result = await databaseService.users.deleteOne({ _id: new ObjectId(userId) })

    if (result.deletedCount === 0) {
      throw new Error(USER_MESSAGES.USER_NOT_FOUND)
    }

    return { message: 'User deleted successfully' }
  }

  async forgotPassword(email: string) {
    const normalizedEmail = email.trim()
    // Tìm user theo email (không phân biệt hoa thường)
    const user = await databaseService.users.findOne({
      email: {
        $regex: new RegExp(`^${normalizedEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
      }
    })
    if (!user) {
      throw new Error(USER_MESSAGES.EMAIL_NOT_FOUND)
    }

    if (!user.email) {
      throw new Error(USER_MESSAGES.EMAIL_NOT_FOUND)
    }

    // Tạo forgot password token
    const forgotPasswordToken = await signToken({
      payload: { user_id: user._id.toString(), token_type: TokenType.ForgotPasswordToken },
      options: { expiresIn: '15m', algorithm: 'HS256' }
    })

    // Lưu token vào database
    await databaseService.users.updateOne(
      { _id: user._id },
      {
        $set: {
          forgot_password_token: forgotPasswordToken as string,
          updated_at: new Date()
        }
      }
    )
    await syncAccountFields(user._id, {
      forgot_password_token: forgotPasswordToken as string,
      updated_at: new Date()
    })

    // Gửi email với link reset password
    await sendResetPasswordEmail(user.email, forgotPasswordToken as string)

    return { message: USER_MESSAGES.FORGOT_PASSWORD_SUCCESS }
  }

  async resetPassword(forgotPasswordToken: string, newPassword: string) {
    const normalizedToken = forgotPasswordToken.trim()

    let decoded: { user_id?: string; token_type?: TokenType }
    try {
      decoded = (await verifyToken(normalizedToken)) as { user_id?: string; token_type?: TokenType }
    } catch {
      throw new Error(USER_MESSAGES.INVALID_FORGOT_PASSWORD_TOKEN)
    }

    if (decoded.token_type !== TokenType.ForgotPasswordToken || !decoded.user_id) {
      throw new Error(USER_MESSAGES.INVALID_FORGOT_PASSWORD_TOKEN)
    }

    const user = await databaseService.users.findOne({
      _id: new ObjectId(decoded.user_id)
    })

    if (!user || user.forgot_password_token !== normalizedToken) {
      throw new Error(USER_MESSAGES.INVALID_FORGOT_PASSWORD_TOKEN)
    }

    const hashedPassword = hashPassword(newPassword)

    const result = await databaseService.users.updateOne(
      { _id: user._id, forgot_password_token: normalizedToken },
      {
        $set: {
          password: hashedPassword,
          updated_at: new Date()
        },
        $unset: { forgot_password_token: '' }
      }
    )

    if (result.modifiedCount === 0) {
      throw new Error(USER_MESSAGES.INVALID_FORGOT_PASSWORD_TOKEN)
    }

    await syncAccountFields(user._id, {
      password: hashedPassword,
      forgot_password_token: undefined,
      updated_at: new Date()
    })

    return { message: USER_MESSAGES.RESET_PASSWORD_SUCCESS }
  }

  async changePassword(userId: string, oldPassword: string, newPassword: string) {
    // Tìm user
    const user = await databaseService.users.findOne({ _id: new ObjectId(userId) })
    if (!user) {
      throw new Error(USER_MESSAGES.USER_NOT_FOUND)
    }

    const isOldPasswordValid = await verifyPassword(oldPassword, user.password)
    if (!isOldPasswordValid) {
      throw new Error(USER_MESSAGES.OLD_PASSWORD_INCORRECT)
    }

    // Hash password mới
    const hashedNewPassword = hashPassword(newPassword)

    const result = await databaseService.users.updateOne(
      { _id: new ObjectId(userId) },
      {
        $set: {
          password: hashedNewPassword,
          updated_at: new Date()
        }
      }
    )

    if (result.modifiedCount === 0) {
      throw new Error(USER_MESSAGES.USER_NOT_FOUND)
    }

    await syncAccountFields(new ObjectId(userId), {
      password: hashedNewPassword,
      updated_at: new Date()
    })

    return { message: USER_MESSAGES.CHANGE_PASSWORD_SUCCESS }
  }
}

export const usersServices = new UsersServices()
