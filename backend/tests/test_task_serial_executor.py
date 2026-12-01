import importlib.util
import pathlib
import threading
import time
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "app" / "services" / "task_serial_executor.py"
spec = importlib.util.spec_from_file_location("task_serial_executor", MODULE_PATH)
if spec is None or spec.loader is None:
    raise ImportError("task_serial_executor module spec not found")
task_serial_executor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(task_serial_executor)
SerialTaskExecutor = task_serial_executor.SerialTaskExecutor


class TestTaskExecutor(unittest.TestCase):
    """
    `SerialTaskExecutor` 现在是 `ConcurrentTaskExecutor` 的兼容别名：
    用**有界线程池**并发执行任务，而不是原来的全局串行锁。
    因此这里验证的是新契约：
      - 并发提交的每个任务都会被执行，且 `run()` 返回任务结果；
      - `max_workers=1` 时仍然逐条串行（这是「有界」的含义）。

    历史上这里断言「两个任务绝不同时运行」，与当前实现（默认 3 个 worker）
    相矛盾，故更新为按 worker 数量判断。
    """

    def test_executor_runs_all_tasks_and_returns_results(self):
        executor = SerialTaskExecutor(max_workers=3)
        try:
            results = []
            lock = threading.Lock()

            def work(i):
                return i * 2

            def target(i):
                value = executor.run(work, i)
                with lock:
                    results.append(value)

            threads = [threading.Thread(target=target, args=(i,)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            self.assertEqual(sorted(results), [0, 2, 4, 6])
        finally:
            executor.shutdown()

    def test_single_worker_serializes_tasks(self):
        executor = SerialTaskExecutor(max_workers=1)
        try:
            state_lock = threading.Lock()
            state = {"active": 0, "peak_active": 0}

            def critical_work():
                with state_lock:
                    state["active"] += 1
                    state["peak_active"] = max(state["peak_active"], state["active"])
                time.sleep(0.05)
                with state_lock:
                    state["active"] -= 1

            threads = [
                threading.Thread(target=lambda: executor.run(critical_work))
                for _ in range(2)
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join()

            self.assertEqual(state["peak_active"], 1)
        finally:
            executor.shutdown()


if __name__ == "__main__":
    unittest.main()
