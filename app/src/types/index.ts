export type Role = 'super_admin' | 'user'
export type UserStatus = 'active' | 'disabled'

export interface User {
  id: string
  username: string
  role: Role
  status: UserStatus
}
