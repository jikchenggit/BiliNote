import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Github,
  Star,
  Sparkles,
  Wrench,
  Rocket,
  ScrollText,
} from 'lucide-react'
import { ScrollArea } from '@/components/ui/scroll-area.tsx'
import logo from '@/assets/icon.svg'
import { APP_NAME, REPO_URL, REPO_GIT_URL, UPSTREAM_REPO_URL } from '@/config/brand'

export default function AboutPage() {
  const appVersion = __APP_VERSION__
  return (
    <ScrollArea className={'h-full overflow-y-auto bg-white dark:bg-card'}>
      <div className="container mx-auto px-4 py-12">
        {/* Hero Section */}
        <div className="mb-16 flex flex-col items-center justify-center text-center">
          <div className="mb-4 flex items-center gap-4">
            <img
              src={logo}
              alt={`${APP_NAME} Logo`}
              width={50}
              height={50}
              className="rounded-lg"
            />
            <h1 className="text-3xl font-bold tracking-tight">{APP_NAME} v{appVersion}</h1>
          </div>
          <p className="text-muted-foreground mb-6 text-base">
            开源 AI 视频笔记与课程知识库学习平台
          </p>

          <div className="mb-8 flex flex-wrap justify-center gap-2">
            <Badge variant="secondary">MIT License</Badge>
            <Badge variant="secondary">React</Badge>
            <Badge variant="secondary">FastAPI</Badge>
            <Badge variant="secondary">Docker Compose</Badge>
            <Badge variant="secondary">Active</Badge>
          </div>

          <div className="flex flex-wrap justify-center gap-4">
            <Button asChild>
              <a href={REPO_URL} target="_blank" rel="noreferrer">
                <Github className="mr-2 h-4 w-4" />
                GitHub 仓库
              </a>
            </Button>
          </div>
        </div>

        {/* Project Introduction */}
        <section className="mb-16">
          <h2 className="mb-6 flex items-center justify-center gap-2 text-center text-2xl font-semibold tracking-tight">
            <Sparkles className="h-5 w-5 text-primary" />
            项目简介
          </h2>
          <div className="mx-auto max-w-3xl text-center">
            <p className="text-lg">
              {APP_NAME} 是一个开源的 AI 视频笔记与课程知识库学习平台：通过哔哩哔哩、YouTube、抖音等视频链接
              自动生成结构化 Markdown 笔记，并围绕课程组织学习进度、Obsidian 风格自演进 LLM Wiki 知识库、
              课程绑定看板与后台任务中心，支持管理员/学员多用户协作。基于上游开源项目 BiliNote 独立演进。
            </p>
          </div>
        </section>

        {/* Features Section */}
        <section className="mb-16">
          <h2 className="mb-8 flex items-center justify-center gap-2 text-center text-2xl font-semibold tracking-tight">
            <Wrench className="h-5 w-5 text-primary" />
            功能特性
          </h2>
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {[
              { title: '多平台视频笔记', desc: '支持 Bilibili、YouTube、抖音、本地视频，自动生成结构化 Markdown 笔记' },
              { title: '课程学习平台', desc: '多课程编排、章节绑定视频与课件、学习进度跟踪' },
              { title: 'Wiki 知识库', desc: 'Obsidian 风格自演进 LLM Wiki：课件摄入、词条搜索、双向链接' },
              { title: '课程绑定看板', desc: '拖拽绑定课件与视频节点，可视化整理课程资料' },
              { title: '任务中心', desc: '视频转写与 Wiki 摄入后台队列，实时进度、断点恢复' },
              { title: '多用户与权限', desc: '管理员/学员双角色，批量注册、自定义用户名与头像' },
              { title: '思维导图', desc: '笔记一键生成思维导图，支持层级细节调节' },
              { title: '智能截图与跳转', desc: '自动截取关键画面插入笔记，支持原片时间点跳转' },
              { title: '本地转写与自定义模型', desc: 'Fast-Whisper 等本地音频转写，自由配置模型供应商' },
            ].map((feature, index) => (
              <Card key={index} className="h-full">
                <CardContent className="pt-2">
                  <h3 className="mb-2 text-base font-semibold">{feature.title}</h3>
                  <p className="text-muted-foreground text-sm">{feature.desc}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        {/* Quick Start Section */}
        <section className="mb-16">
          <h2 className="mb-8 flex items-center justify-center gap-2 text-center text-2xl font-semibold tracking-tight">
            <Rocket className="h-5 w-5 text-primary" />
            快速开始
          </h2>
          <Tabs defaultValue="manual" className="mx-auto max-w-3xl">
            <TabsList className="grid w-full grid-cols-2">
              <TabsTrigger value="manual">手动安装</TabsTrigger>
              <TabsTrigger value="docker">Docker 部署</TabsTrigger>
            </TabsList>
            <TabsContent value="manual" className="mt-6 space-y-6">
              <div>
                <h3 className="mb-3 text-xl font-semibold">1. 克隆仓库</h3>
                <div className="bg-muted rounded-md p-4 font-mono text-sm">
                  git clone {REPO_GIT_URL}
                  <br />
                  cd BiliNote
                  <br />
                  mv .env.example .env
                </div>
                <p className="text-muted-foreground mt-2 text-sm">
                  仓库目录名 BiliNote 为历史沿用，产品名为 {APP_NAME}
                </p>
              </div>
              <div>
                <h3 className="mb-3 text-xl font-semibold">2. 启动后端（FastAPI）</h3>
                <div className="bg-muted rounded-md p-4 font-mono text-sm">
                  cd backend
                  <br />
                  pip install -r requirements.txt
                  <br />
                  python main.py
                </div>
              </div>
              <div>
                <h3 className="mb-3 text-xl font-semibold">3. 启动前端（Vite + React）</h3>
                <div className="bg-muted rounded-md p-4 font-mono text-sm">
                  cd BillNote_frontend
                  <br />
                  pnpm install
                  <br />
                  pnpm dev
                </div>
              </div>
              <p>
                访问：<code className="bg-muted rounded px-2 py-1">http://localhost:3015</code>
              </p>
            </TabsContent>
            <TabsContent value="docker" className="mt-6 space-y-6">
              <div>
                <h3 className="mb-3 text-xl font-semibold">1. 克隆仓库</h3>
                <div className="bg-muted rounded-md p-4 font-mono text-sm">
                  git clone {REPO_GIT_URL}
                  <br />
                  cd BiliNote
                  <br />
                  mv .env.example .env
                </div>
              </div>
              <div>
                <h3 className="mb-3 text-xl font-semibold">2. 启动 Docker Compose</h3>
                <div className="bg-muted rounded-md p-4 font-mono text-sm">
                  docker compose up --build
                </div>
              </div>
              <p>
                默认端口：
                <br />
                前端：http://localhost:${'{FRONTEND_PORT}'}
                <br />
                后端：http://localhost:${'{BACKEND_PORT}'}
                <br />
                <span className="text-muted-foreground text-sm">
                  .env 文件中可自定义端口与环境配置
                </span>
              </p>
            </TabsContent>
          </Tabs>
        </section>

        {/* License Section */}
        <section className="mb-8 text-center">
          <h2 className="mb-4 flex items-center justify-center gap-2 text-2xl font-semibold tracking-tight">
            <ScrollText className="h-5 w-5 text-primary" />
            License
          </h2>
          <p>MIT License</p>
          <p className="text-muted-foreground mt-2 text-sm">
            基于开源项目{' '}
            <a className="underline" href={UPSTREAM_REPO_URL} target="_blank" rel="noreferrer">
              BiliNote
            </a>
            （MIT License）二次开发，感谢上游作者与贡献者
          </p>
        </section>

        {/* Footer */}
        <footer className="border-t pt-8 text-center">
          <p className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <Star className="h-3.5 w-3.5 text-amber-500" />
            你的支持与反馈是我持续优化的动力！欢迎 PR、提 issue、Star
          </p>
        </footer>
      </div>
    </ScrollArea>
  )
}