"use client";

import * as React from "react";
import {
  Switch as PrimitivesSwitch,
  SwitchThumb as PrimitivesSwitchThumb,
} from "@radix-ui/react-switch";
import { cn } from "@/lib/utils";

const Switch = React.forwardRef<
  React.ElementRef<typeof PrimitivesSwitch>,
  React.ComponentPropsWithoutRef<typeof PrimitivesSwitch>
>(({ className, ...props }, ref) => (
  <PrimitivesSwitch
    ref={ref}
    className={cn(
      "peer inline-flex h-[20px] w-[36px] shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0b57d0] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-[#0b57d0] data-[state=unchecked]:bg-[#e0e2ec] dark:data-[state=unchecked]:bg-[#161719]",
      className
    )}
    {...props}
  />
));
Switch.displayName = PrimitivesSwitch.displayName;

const SwitchThumb = React.forwardRef<
  React.ElementRef<typeof PrimitivesSwitchThumb>,
  React.ComponentPropsWithoutRef<typeof PrimitivesSwitchThumb>
>(({ className, ...props }, ref) => (
  <PrimitivesSwitchThumb
    ref={ref}
    className={cn(
      "pointer-events-none block h-[16px] w-[16px] rounded-full bg-white shadow-md ring-0 transition-transform data-[state=checked]:translate-x-full data-[state=unchecked]:translate-x-0",
      className
    )}
    {...props}
  />
));
SwitchThumb.displayName = PrimitivesSwitchThumb.displayName;

export { Switch, SwitchThumb };
