# Security Testing Guide

## Quick Test Script

### 1. Start the API Server
```bash
cd api
npm run start:dev
```

Wait for: `Application is running on: http://localhost:2341`

### 2. Test Authentication Flow

#### Register User A
```bash
# Initiate registration
curl -X POST http://localhost:2341/auth/initiate-registration \
  -H "Content-Type: application/json" \
  -d '{
    "email": "userA@test.com",
    "username": "userA",
    "full_name": "User A"
  }'

# Check email for OTP, then verify (replace OTP_CODE with actual code)
curl -X POST http://localhost:2341/auth/verify-registration \
  -H "Content-Type: application/json" \
  -d '{
    "email": "userA@test.com",
    "username": "userA",
    "full_name": "User A",
    "otp": "OTP_CODE"
  }'
```

Save the `access_token` from response as `TOKEN_A`

#### Register User B
```bash
# Initiate registration
curl -X POST http://localhost:2341/auth/initiate-registration \
  -H "Content-Type: application/json" \
  -d '{
    "email": "userB@test.com",
    "username": "userB",
    "full_name": "User B"
  }'

# Verify (replace OTP_CODE)
curl -X POST http://localhost:2341/auth/verify-registration \
  -H "Content-Type: application/json" \
  -d '{
    "email": "userB@test.com",
    "username": "userB",
    "full_name": "User B",
    "otp": "OTP_CODE"
  }'
```

Save the `access_token` from response as `TOKEN_B`

### 3. Test User Isolation

#### Create Chat as User A
```bash
curl -X POST http://localhost:2341/chats \
  -H "Authorization: Bearer TOKEN_A" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "User A Private Chat"
  }'
```

Save the chat `id` as `CHAT_A_ID`

#### Try to Access User A's Chat as User B (Should Fail)
```bash
# This should return 403 Forbidden
curl -X GET http://localhost:2341/chats/CHAT_A_ID \
  -H "Authorization: Bearer TOKEN_B"
```

**Expected**: `403 Forbidden - You do not have access to this chat`

#### Get Chats as User A
```bash
curl -X GET http://localhost:2341/chats \
  -H "Authorization: Bearer TOKEN_A"
```

**Expected**: Returns User A's chats only

#### Get Chats as User B
```bash
curl -X GET http://localhost:2341/chats \
  -H "Authorization: Bearer TOKEN_B"
```

**Expected**: Returns User B's chats only (empty if none created)

### 4. Test Without Authentication (Should Fail)

```bash
# This should return 401 Unauthorized
curl -X GET http://localhost:2341/chats
```

**Expected**: `401 Unauthorized`

## UI Testing Steps

### Step 1: Test User A
1. Open browser
2. Go to `http://localhost:2340/signup`
3. Create account for User A
4. Login
5. Create a chat titled "User A's Secret Chat"
6. Send a message: "This is User A's private message"
7. Note the URL (e.g., `/chat/abc123`)
8. **Logout**

### Step 2: Test User B
1. In same or different browser
2. Go to `http://localhost:2340/signup`
3. Create account for User B
4. Login
5. Navigate to `/new` or `/chats`
6. **VERIFY**: Should NOT see "User A's Secret Chat"
7. **VERIFY**: Sidebar should be empty or show only User B's chats
8. **VERIFY**: Profile shows "User B" not "User A"

### Step 3: Test Unauthorized Access
1. Still logged in as User B
2. Manually navigate to User A's chat URL: `/chat/abc123`
3. **VERIFY**: Should show error or redirect
4. **VERIFY**: Should NOT be able to see User A's messages
5. Check browser console for 403 error

### Step 4: Test Fresh Account
1. Create User C account
2. Login
3. Go to `/new`
4. **VERIFY**: Empty state (no chats)
5. **VERIFY**: "No chats yet" or similar message
6. **VERIFY**: Profile shows User C's information

## Success Criteria

✅ Each user sees only their own data
✅ Attempting to access another user's resource returns 403
✅ No authentication returns 401
✅ User profiles show correct user info
✅ Sidebar chat list is user-specific
✅ Creating chats/messages auto-assigns to current user

## If Tests Fail

### Check These:
1. API server is running on port 2341
2. Frontend is running on port 2340
3. Database is running and accessible
4. JWT_SECRET is set in API .env file
5. Cookies are enabled in browser
6. No CORS errors in browser console

### Common Issues:
- **401 on all requests**: Token not being sent, check cookies
- **403 on own resources**: User ID mismatch, check database
- **Still seeing other users' data**: Clear browser cache, restart API
- **Login fails**: Check OTP email delivery, check API logs

### Debug Commands:
```bash
# Check API logs
cd api
npm run start:dev

# Check database
npx prisma studio

# Clear build cache
rm -rf dist
npm run build
```

## Expected HTTP Status Codes

- `200 OK` - Successful request with proper auth
- `201 Created` - Resource created successfully
- `401 Unauthorized` - No token or invalid token
- `403 Forbidden` - Valid token but no access to resource
- `404 Not Found` - Resource doesn't exist

## Testing Checklist

- [ ] User A can create chats
- [ ] User B cannot see User A's chats
- [ ] User A cannot see User B's chats
- [ ] Unauthenticated requests are blocked
- [ ] Profile shows correct user info
- [ ] Sidebar shows user-specific chats
- [ ] Direct URL access to other's chats is blocked
- [ ] Creating resources sets correct user ID
- [ ] Messages show correct sender
- [ ] Panels are isolated by chat access

