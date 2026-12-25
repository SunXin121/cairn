import { useEffect, useRef, useState } from 'react'
import { api, type UserInfo } from '../api'
import { isPasskeySupported, loginWithPasskey } from '../auth/webauthn'
import { IconBack, IconEye, IconEyeOff, IconFingerprint, IconShield, Logo } from '../components/icons'
import { Button, Input } from '../components/ui'
import { setPageMeta } from '../seo'

const RE_USERNAME = /^[A-Za-z0-9_.-]{2,32}$/

export default function Login({
  onLogin,
  initialAllowRegister,
}: {
  onLogin: (user?: UserInfo) => void
  initialAllowRegister?: boolean
}) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [allowRegister, setAllowRegister] = useState(Boolean(initialAllowRegister))
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [pw, setPw] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [totpStep, setTotpStep] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [passkeyBusy, setPasskeyBusy] = useState(false)
  const totpInputRef = useRef<HTMLInputElement>(null)
  const usernameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (initialAllowRegister !== undefined) {
      setAllowRegister(initialAllowRegister)
      return
    }
    api
      .me()
      .then((r) => setAllowRegister(Boolean(r.allow_register)))
      .catch(() => {})
  }, [initialAllowRegister])

  const effectiveMode = mode === 'register' && allowRegister ? 'register' : 'login'

  useEffect(() => {
    setPageMeta({ title: effectiveMode === 'register' ? '注册 - Cairn' : '登录 - Cairn' })
  }, [effectiveMode])

  useEffect(() => {
    if (totpStep) {
      requestAnimationFrame(() => totpInputRef.current?.focus())
    }
  }, [totpStep])

  const switchMode = (next: 'login' | 'register') => {
    setMode(next)
    setTotpStep(false)
    setTotpCode('')
    setErr('')
    requestAnimationFrame(() => usernameInputRef.current?.focus())
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanUser = username.trim()
    setErr('')

    if (effectiveMode === 'register') {
      if (!RE_USERNAME.test(cleanUser)) {
        setErr('用户名需为 2~32 位字母、数字或 _.-')
        return
      }
      if (pw.length < 8) {
        setErr('密码至少 8 位')
        return
      }
      setBusy(true)
      try {
        const res = await api.register(cleanUser, pw, displayName.trim() || undefined)
        onLogin(res?.user)
      } catch (e: any) {
        setErr(e.message || '注册失败')
      } finally {
        setBusy(false)
      }
      return
    }

    setBusy(true)
    try {
      const res = await api.login(cleanUser, pw, totpStep ? totpCode.trim() : undefined)
      if (res?.totp_required) {
        setTotpStep(true)
        setTotpCode('')
        return
      }
      onLogin(res?.user)
    } catch (e: any) {
      setErr(e.message || '登录失败')
    } finally {
      setBusy(false)
    }
  }

  const handlePasskeyLogin = async () => {
    setPasskeyBusy(true)
    setErr('')
    try {
      const trimmedUser = username.trim()
      const user = await loginWithPasskey(trimmedUser || undefined)
      onLogin(user)
    } catch (e: any) {
      setErr(e.message || 'Passkey 验证未通过')
    } finally {
      setPasskeyBusy(false)
    }
  }

  const showPasskeyButton = effectiveMode === 'login' && !totpStep && isPasskeySupported()

  return (
    <main id="main-content" className="relative flex min-h-dvh items-center justify-center bg-base p-4">
      <form
        aria-label={effectiveMode === 'register' ? '注册账号' : '账号登录'}
        className="relative flex w-full max-w-[368px] animate-rise flex-col items-center rounded-xl border border-line-subtle bg-surface px-6 py-8 shadow-card sm:px-8"
        onSubmit={submit}
      >
        <span className="grid size-15 place-items-center rounded-[17px] border border-line-subtle bg-surface shadow-card">
          <Logo size={38} className="rounded-[10px]" />
        </span>
        <h1 className="mt-4 mb-5 text-[25px] font-semibold tracking-[-0.025em] text-ink">Cairn</h1>

        {totpStep ? (
          <div className="flex w-full flex-col gap-3">
            <div className="flex items-center justify-center gap-1.5 text-[12.5px] font-medium text-ink-2">
              <IconShield width={14} height={14} className="text-accent" />
              <span>两步验证</span>
            </div>
            <Input
              ref={totpInputRef}
              type="text"
              inputMode="text"
              autoComplete="one-time-code"
              placeholder="6 位动态口令 或 XXXX-XXXX 恢复码"
              aria-label="两步验证码或恢复码"
              className="h-11 text-center font-mono text-[15px] tracking-wider md:h-10"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
            />
          </div>
        ) : (
          <div className="flex w-full flex-col gap-2.5">
            <Input
              ref={usernameInputRef}
              type="text"
              autoFocus
              autoComplete="username"
              placeholder={effectiveMode === 'register' ? '用户名（2~32 位字母、数字或 _.-）' : '用户名'}
              aria-label="用户名"
              className="h-11 text-[14px] md:h-10"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />

            {effectiveMode === 'register' && (
              <Input
                type="text"
                autoComplete="nickname"
                placeholder="显示名称（可选）"
                aria-label="显示名称"
                className="h-11 text-[14px] md:h-10"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            )}

            <div className="relative w-full">
              <Input
                type={showPw ? 'text' : 'password'}
                autoComplete={effectiveMode === 'register' ? 'new-password' : 'current-password'}
                placeholder={effectiveMode === 'register' ? '密码（至少 8 位）' : '密码'}
                aria-label="密码"
                className="h-11 pr-10 text-[14px] md:h-10"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
              />
              <button
                type="button"
                aria-label={showPw ? '隐藏密码' : '显示密码'}
                tabIndex={-1}
                className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-ink-4 transition-colors hover:bg-hover hover:text-ink-2"
                onClick={() => setShowPw((v) => !v)}
              >
                {showPw ? <IconEyeOff width={15} height={15} /> : <IconEye width={15} height={15} />}
              </button>
            </div>
          </div>
        )}

        {err && (
          <div
            role="alert"
            className="mt-2.5 w-full rounded-md bg-[color-mix(in_oklab,var(--danger)_10%,transparent)] px-3 py-1.5 text-[12.5px] text-danger"
          >
            {err}
          </div>
        )}

        <Button
          type="submit"
          variant="primary"
          size="lg"
          block
          loading={busy}
          disabled={totpStep ? !totpCode.trim() : !username.trim() || !pw}
          className="mt-3.5"
        >
          {effectiveMode === 'register'
            ? busy
              ? '注册中…'
              : '注册并进入'
            : busy
              ? '验证中…'
              : totpStep
                ? '验证并进入'
                : '登录'}
        </Button>

        {totpStep && (
          <button
            type="button"
            className="mt-3 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent text-[12.5px] text-ink-3 transition-colors hover:text-ink"
            onClick={() => {
              setTotpStep(false)
              setTotpCode('')
              setErr('')
            }}
          >
            <IconBack width={13} height={13} /> 返回重新登录
          </button>
        )}

        {showPasskeyButton && (
          <>
            <div className="my-3.5 flex w-full items-center gap-3 text-[11.5px] text-ink-4">
              <span className="h-px flex-1 bg-line-subtle" />
              <span>Passkey</span>
              <span className="h-px flex-1 bg-line-subtle" />
            </div>
            <Button
              type="button"
              size="lg"
              block
              loading={passkeyBusy}
              icon={<IconFingerprint width={17} height={17} className="text-accent" />}
              onClick={handlePasskeyLogin}
            >
              使用 Passkey 免密登录
            </Button>
          </>
        )}

        {!totpStep && allowRegister && (
          <button
            type="button"
            className="mt-4 cursor-pointer border-0 bg-transparent text-[12.5px] text-ink-3 transition-colors hover:text-ink"
            onClick={() => switchMode(effectiveMode === 'register' ? 'login' : 'register')}
          >
            {effectiveMode === 'register' ? '已有账号？返回登录' : '没有账号？注册账号'}
          </button>
        )}
      </form>
    </main>
  )
}
