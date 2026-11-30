def is_cuda_available() -> bool:
    """优先用 torch 检测 CUDA；未装 torch 时回退到 ctranslate2 检测，避免 uv 同步卸载可选 torch 后误判无 GPU。"""
    try:
        import torch
        if torch.cuda.is_available():
            return True
    except Exception:
        pass

    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def is_torch_installed() -> bool:
    try:
        import torch
        return True
    except ImportError:
        return False
