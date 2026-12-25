import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { isPasskeySupported, loginWithPasskey } from '../auth/webauthn'
import { IconBack, IconEye, IconEyeOff, IconFingerprint, IconShield, Logo } from '../components/icons'
import { Button, Input } from '../components/ui'
import { setPageMeta } from '../seo'

export default function Login({
  onLogin,
  initialHasPasskey,
}: {
  onLogin: () => void
  initialHasPasskey?: boolean
}) {
  const [pw, setPw] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [totpStep, setTotpStep] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [hasPasskey, setHasPasskey] = useState(Boolean(initialHasPasskey))
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [passkeyBusy, setPasskeyBusy] = useState(false)
  const totpInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setPageMeta({ title: '登录 - Cairn' })
    if (initialHasPasskey !== undefined) {
      setHasPasskey(initialHasPasskey)
      return
    }
    api
      .me()
      .then((r) => setHasPasskey(Boolean(r.has_passkey)))
      .catch(() => {})
  }, [initialHasPasskey])

  useEffect(() => {
    if (totpStep) {
      requestAnimationFrame(() => totpInputRef.current?.focus())
    }
  }, [totpStep])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setErr('')
    try {
      const res = await api.login(pw, totpStep ? totpCode.trim() : undefined)
      if (res?.totp_required) {
        setTotpStep(true)
        setTotpCode('')
        return
      }
      onLogin()
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  const handlePasskeyLogin = async () => {
    setPasskeyBusy(true)
    setErr('')
    try {
      await loginWithPasskey()
      onLogin()
    } catch (e: any) {
      setErr(e.message || 'Passkey 验证未通过')
    } finally {
      setPasskeyBusy(false)
    }
  }

  const showPasskeyButton = !totpStep && hasPasskey && isPasskeySupported()

  return (
    <main id="main-content" className="relative flex min-h-dvh items-center justify-center bg-base p-4">
      <form
        aria-label="管理员登录"
        className="relative flex w-full max-w-[368px] animate-rise flex-col items-center rounded-xl border border-line-subtle bg-surface px-6 py-8 shadow-card sm:px-8"
        onSubmit={submit}
      >
        <span className="grid size-15 place-items-center rounded-[17px] border border-line-subtle bg-surface shadow-card">
          <Logo size={38} className="rounded-[10px]" />
        </span>
        <h1 className="mt-4 mb-1 text-[25px] font-semibold tracking-[-0.025em] text-ink">Cairn</h1>
        {totpStep && (
          <div className="mb-5 flex items-center gap-1.5 text-[12.5px] text-ink-3">
            <IconShield width={14} height={14} className="text-accent" />
            <span>请输入两步验证码或一次性恢复码</span>
          </div>
        )}
        {!totpStep && <div className="mb-5" />}

        {totpStep ? (
          <div className="w-full">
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
          <div className="relative w-full">
            <Input
              type={showPw ? 'text' : 'password'}
              autoFocus
              autoComplete="current-password"
              placeholder="管理密码"
              aria-label="管理密码"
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
          disabled={totpStep ? !totpCode.trim() : !pw}
          className="mt-3.5"
        >
          {busy ? '验证中…' : totpStep ? '验证并进入' : '进入'}
        </Button>

        {totpStep && (
          <button
            type="button"
            className="mt-3 inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent text-[12.5px] text-ink-3 hover:text-ink"
            onClick={() => {
              setTotpStep(false)
              setTotpCode('')
              setErr('')
            }}
          >
            <IconBack width={13} height={13} /> 返回重新输入管理密码
          </button>
        )}

        {showPasskeyButton && (
          <>
            <div className="my-4 flex w-full items-center gap-3 text-[11.5px] text-ink-4">
              <span className="h-px flex-1 bg-line-subtle" />
              <span>或免密硬件认证</span>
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
      </form>
    </main>
  )
}
