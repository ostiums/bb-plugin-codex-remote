import type { ButtonHTMLAttributes } from "react";

export function OutlineButton(props: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "title">) {
  return (
    <button
      type="button"
      className="inline-flex h-8 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md border border-input bg-transparent px-3 text-xs font-medium transition-colors duration-150 hover:bg-state-hover hover:text-foreground hover:duration-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_[data-icon-root]]:pointer-events-none [&_[data-icon-root]]:size-4 [&_[data-icon-root]]:shrink-0"
      {...props}
    />
  );
}
