import { FC } from 'react'
import { Check } from 'lucide-react'

interface Step {
  label: string
  key: string
  Icon?: React.ReactNode // 加一个可选的 Lottie 动画
}

interface StepBarProps {
  steps: Step[]
  currentStep: string
}

const StepBar: FC<StepBarProps> = ({ steps, currentStep }) => {
  const currentIndex = steps.findIndex(step => step.key === currentStep)

  return (
    <div className="flex w-full items-start">
      {steps.map((step, index) => {
        const isDone = index < currentIndex
        const isActive = index <= currentIndex
        const isCurrent = index === currentIndex
        return (
          <div key={step.key} className="relative flex flex-1 flex-col items-center">
            {/* 连接线：位于圆圈中心高度，从上一节点圆心连到当前节点圆心 */}
            {index > 0 && (
              <div
                className={`absolute right-1/2 top-4 h-0.5 w-full -translate-y-1/2 rounded-full transition-colors ${
                  isActive ? 'bg-primary' : 'bg-border'
                }`}
              />
            )}

            {/* 圆圈或者Lottie */}
            <div className="relative z-10 flex flex-col items-center justify-center">
              <div
                className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold transition-all ${
                  isCurrent
                    ? 'bg-primary text-primary-foreground ring-4 ring-primary/15'
                    : isActive
                      ? 'bg-primary text-primary-foreground'
                      : 'border border-border bg-muted text-muted-foreground'
                }`}
              >
                {isDone ? <Check className="h-3.5 w-3.5" /> : index + 1}
              </div>
              {/* 当前步骤显示动画 */}
              {isCurrent && step.Icon && (
                <div className="absolute top-10 h-16 w-16">{step.Icon}</div>
              )}
            </div>

            {/* 步骤名称 */}
            <div
              className={`mt-2.5 text-center text-xs ${
                isCurrent ? 'font-semibold text-primary' : isActive ? 'text-foreground' : 'text-muted-foreground'
              }`}
            >
              {step.label}
            </div>
          </div>
        )
      })}
    </div>
  )
}

export default StepBar