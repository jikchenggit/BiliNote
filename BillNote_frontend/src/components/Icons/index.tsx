import * as Icons from '@lobehub/icons';
import { Ban } from 'lucide-react';

interface AILogoProps {
    name: string;               // 图标名称（区分大小写！如 OpenAI、DeepSeek）
    style?: 'Color' | 'Text' | 'Outlined' | 'Glyph';
    size?: number;
}

const AILogo = ({ name, style = 'Color', size = 24 }: AILogoProps) => {
    const IconComp = (name ? Icons[name as keyof typeof Icons] : undefined) as any;
    if (!IconComp) {
        if (name && name !== 'custom') {
            console.warn(`AILogo: 未匹配到图标，使用占位: ${name}`);
        }
        return <Ban size={size} className="text-muted-foreground" />;
    }

    const Variant = IconComp[style] as any;
    if (!Variant) {
        return <IconComp size={size} />;
    }

    return <Variant size={size} />;
};

export default AILogo;