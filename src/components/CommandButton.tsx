import { Button, Tooltip, type ButtonProps } from "@fluentui/react-components";

export function CommandButton({ label, className = "", ...props }: ButtonProps & { label: string }) {
  return (
    <Tooltip content={label} relationship="label">
      <Button appearance="subtle" size="small" {...props} aria-label={label} className={`toolbar-command ${className}`}>
        <span className="toolbar-label">{label}</span>
      </Button>
    </Tooltip>
  );
}
