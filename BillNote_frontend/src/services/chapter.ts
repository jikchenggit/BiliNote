import request from '@/utils/request'

// 查询章节元信息（显示名 + PDF 绑定）
export const getChapterMeta = (task_id: string) => {
  return request.get(`/chapter/${task_id}`)
}

// 单个绑定课件
export const bindChapterPdfApi = (task_id: string, pdf_filename: string) => {
  return request.post('/chapter/bind', { task_id, pdf_filename })
}

// 解除绑定
export const unbindChapterPdfApi = (task_id: string) => {
  return request.post('/chapter/unbind', { task_id })
}

// 拉取全部绑定（task_id -> pdf 文件名），用于页面加载时水合本地状态
export const getChapterBindings = () => {
  return request.get('/chapter/bindings')
}

// 批量绑定（按文件名前缀自动配对，video_names 与 task_ids 一一对应）
export const batchBindPdfApi = (
  task_ids: string[],
  pdf_filenames: string[],
  course?: string,
  video_names?: string[],
) => {
  return request.post('/chapter/batch-bind', {
    task_ids,
    pdf_filenames,
    course: course || 'kcsm',
    video_names,
  })
}

// 替换视频（上传新文件，只替换文件不重新生成）
export const replaceVideoApi = (task_id: string, file: File) => {
  const formData = new FormData()
  formData.append('task_id', task_id)
  formData.append('file', file)
  return request.post('/chapter/replace-video', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  })
}

// 重命名（改显示名 + 重命名磁盘文件）
export const renameChapterApi = (task_id: string, new_name: string) => {
  return request.post('/chapter/rename', { task_id, new_name })
}
