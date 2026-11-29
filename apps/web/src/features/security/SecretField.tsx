import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { SecretRef } from '@/lib/api'

export const selectClass =
  'h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50'

export function SecretField({
  id,
  label,
  value,
  onChange,
  required = false,
  disabled,
}: {
  id: string
  label: string
  value?: SecretRef
  onChange: (value: SecretRef | undefined) => void
  required?: boolean
  disabled: boolean
}) {
  const mode = value ? ('keychain' in value ? 'keychain' : 'plaintext') : 'none'
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <Label htmlFor={`${id}-source`}>Credential source</Label>
      <select
        id={`${id}-source`}
        className={selectClass}
        value={mode}
        onChange={(event) =>
          onChange(
            event.target.value === 'none'
              ? undefined
              : event.target.value === 'keychain'
                ? { keychain: '' }
                : { plaintext: '' },
          )
        }
      >
        {!required && <option value="none">No token</option>}
        <option value="plaintext">Secret value</option>
        <option value="keychain">Keychain reference</option>
      </select>
      {value && (
        <>
          <Label htmlFor={id}>{mode === 'keychain' ? `${label} keychain reference` : label}</Label>
          <Input
            id={id}
            type={mode === 'keychain' ? 'text' : 'password'}
            autoComplete="off"
            spellCheck={false}
            required
            maxLength={4096}
            value={'keychain' in value ? value.keychain : value.plaintext}
            aria-describedby={`${id}-help`}
            onChange={(event) =>
              onChange(
                mode === 'keychain'
                  ? { keychain: event.target.value }
                  : { plaintext: event.target.value },
              )
            }
          />
          <p id={`${id}-help`} className="text-xs text-muted-foreground">
            {mode === 'keychain'
              ? 'ATG reads this named credential from your OS keychain.'
              : 'Existing secrets are hidden. Leave the stored value unchanged to preserve it, or replace it with a new secret.'}
          </p>
        </>
      )}
    </fieldset>
  )
}
